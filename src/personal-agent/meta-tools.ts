/**
 * Control-plane Meta-Tools for the Personal Agent.
 *
 * All worker SuperAgentChat sessions remain isolated execution threads.
 * These tools give the single-threaded Personal Agent deterministic read,
 * search, spawn, continue, approve/stop, rename, publish, and white-box
 * memory capabilities without polluting any worker session's transcript.
 */
import type { ChannelPlatform } from '../../shared/channels.ts';
import {
  computePersonalAgentMemoryLimits,
  type ManagedSessionDetail,
  type ManagedSessionSummary,
  type PersonalAgentActionButton,
  type PersonalAgentArtifactItem,
  type PersonalAgentCompactionSummary,
  type PersonalAgentHistoryHit,
  type PersonalAgentLinkItem,
  type PersonalAgentMemoryItem,
  type PersonalAgentMemoryScope,
  type PersonalAgentMessage,
  type PersonalAgentToolCallSummary,
  type PersonalAgentUnifiedRecallResult,
} from '../../shared/personal-agent.ts';
import { formatMessageOrigin } from './archive-search.ts';
import { redactSensitiveSecrets, sanitizeRecalledTextForPrompt } from './security.ts';
import type {
  ChannelDeployPort,
  ChannelDeployResult,
  ChannelDeployTargetKind,
  ChannelSuperAgentTurnResult,
  ChannelUploadedAttachment,
  PersonalAgentHistorySearchOptions,
  PersonalAgentOwner,
  PersonalAgentSessionsPort,
  PersonalAgentStorePort,
} from './types.ts';

export type PersonalAgentMetaToolContext = {
  owner: PersonalAgentOwner;
  store: PersonalAgentStorePort;
  sessions: PersonalAgentSessionsPort;
  deploy?: ChannelDeployPort;
  publicOrigin: string;
};

export type MetaToolResult<T> = {
  data: T;
  toolCall: PersonalAgentToolCallSummary;
};

/**
 * Renders a compact, frozen memory snapshot injected into delegated
 * `SuperAgentChat` workers via `hiddenInstructions`.
 */
export function renderMemoryPromptBlock(memories: readonly PersonalAgentMemoryItem[]): string {
  if (memories.length === 0) return '';
  const profile = memories.filter((m) => m.scope === 'user_profile');
  const working = memories.filter((m) => m.scope === 'working_memory');
  const lines: string[] = ['<personal_agent_memory>'];
  if (profile.length > 0) {
    lines.push('User profile:');
    for (const item of profile) lines.push(`- ${item.key}: ${item.content}`);
  }
  if (working.length > 0) {
    lines.push('Working notes:');
    for (const item of working) lines.push(`- ${item.key}: ${item.content}`);
  }
  lines.push('</personal_agent_memory>');
  return lines.join('\n');
}

export function buildWorkerHiddenInstructions(
  memories: readonly PersonalAgentMemoryItem[],
  platform?: ChannelPlatform,
  persona?: string,
): string {
  const parts = [
    platform
      ? `You are executing a delegated task from the user's Personal Agent (origin: ${platform}).`
      : 'You are executing a delegated task from the user\'s Personal Agent.',
    'Complete the deliverable cleanly using available OpenDesign MCP tools and present outputs with opendesign_present.',
    'Keep final replies concise and actionable so the Personal Agent can summarize them back to the user.',
  ];
  if (persona?.trim()) {
    parts.push(`<personal_agent_persona>\n${persona.trim().slice(0, 1200)}\n</personal_agent_persona>`);
  }
  const memoryBlock = renderMemoryPromptBlock(memories);
  if (memoryBlock) parts.push(memoryBlock);
  return parts.join('\n\n');
}

export function internalAgentPath(chatId: string): string {
  return `/agent/${encodeURIComponent(chatId)}`;
}

const ASSET_URL_RE = /(?:https?:\/\/[^\s)"'\]]+)?\/(?:motion-api|cloud-api|api)\/assets\/([a-zA-Z0-9_-]{6,120})\/versions\/([a-zA-Z0-9_-]{6,120})\/(?:file|media)(?:\?[^\s)"'\]]*)?/g;

export function resolveAssetMediaUrls(
  assetId?: string,
  versionId?: string,
  publicOrigin?: string,
): { previewUrl?: string; downloadUrl?: string } {
  if (!assetId || !versionId) return {};
  const path = `/motion-api/assets/${encodeURIComponent(assetId)}/versions/${encodeURIComponent(versionId)}/file`;
  const base = publicOrigin ? publicOrigin.replace(/\/+$/, '') : '';
  return {
    previewUrl: `${base}${path}`,
    downloadUrl: `${base}${path}?download=1`,
  };
}

export function extractAssetArtifactsFromText(text?: string): PersonalAgentArtifactItem[] {
  if (!text) return [];
  const found: PersonalAgentArtifactItem[] = [];
  const seen = new Set<string>();
  ASSET_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ASSET_URL_RE.exec(text)) !== null) {
    const assetId = match[1];
    const versionId = match[2];
    if (!assetId || !versionId) continue;
    const key = `${assetId}:${versionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const urls = resolveAssetMediaUrls(assetId, versionId);
    found.push({
      id: `asset-${assetId}-${versionId}`,
      kind: 'asset-image',
      assetId,
      versionId,
      previewUrl: urls.previewUrl,
      downloadUrl: urls.downloadUrl,
      url: urls.previewUrl,
    });
  }
  return found;
}

export function mapArtifactsForMessage(
  artifacts?: ReadonlyArray<{
    id?: string;
    kind: string;
    title?: string;
    projectId?: string;
    assetId?: string;
    versionId?: string;
    mimeType?: string;
    width?: number;
    height?: number;
    durationSec?: number;
    url?: string;
    previewUrl?: string;
    downloadUrl?: string;
  }>,
  textFallback?: string,
): PersonalAgentArtifactItem[] {
  const result: PersonalAgentArtifactItem[] = [];
  const seen = new Set<string>();

  for (const art of artifacts ?? []) {
    const assetUrls = resolveAssetMediaUrls(art.assetId, art.versionId);
    const previewUrl = art.previewUrl ?? assetUrls.previewUrl ?? art.url;
    const downloadUrl = art.downloadUrl ?? assetUrls.downloadUrl ?? (art.kind === 'motion-export' ? art.url : undefined);
    const dedupKey = art.assetId && art.versionId
      ? `${art.assetId}:${art.versionId}`
      : art.projectId
        ? `${art.kind}:${art.projectId}`
        : art.id || `${art.kind}:${previewUrl || downloadUrl || art.url || ''}`;
    if (!dedupKey || seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    result.push({
      id: art.id || dedupKey,
      kind: art.kind,
      ...(art.title ? { title: art.title } : {}),
      ...(art.projectId ? { projectId: art.projectId } : {}),
      ...(art.assetId ? { assetId: art.assetId } : {}),
      ...(art.versionId ? { versionId: art.versionId } : {}),
      ...(art.mimeType ? { mimeType: art.mimeType } : {}),
      ...(art.width !== undefined ? { width: art.width } : {}),
      ...(art.height !== undefined ? { height: art.height } : {}),
      ...(art.durationSec !== undefined ? { durationSec: art.durationSec } : {}),
      ...(art.url ? { url: art.url } : {}),
      ...(previewUrl ? { previewUrl } : {}),
      ...(downloadUrl ? { downloadUrl } : {}),
    });
  }

  for (const extra of extractAssetArtifactsFromText(textFallback)) {
    const key = extra.assetId && extra.versionId ? `${extra.assetId}:${extra.versionId}` : extra.id;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(extra);
  }

  return result;
}

export function buildSessionLinks(
  chatId: string,
  publicOrigin: string,
  artifacts?: ReadonlyArray<{
    kind: string;
    title?: string;
    projectId?: string;
    assetId?: string;
    versionId?: string;
    url?: string;
    previewUrl?: string;
    downloadUrl?: string;
  }>,
): PersonalAgentLinkItem[] {
  const base = publicOrigin.replace(/\/+$/, '');
  const links: PersonalAgentLinkItem[] = [];
  const seen = new Set<string>();
  const add = (label: string, url: string | undefined, internalPath?: string) => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    links.push({ label, url, ...(internalPath ? { internalPath } : {}) });
  };

  for (const art of artifacts ?? []) {
    if (art.kind === 'game-project' && art.projectId) {
      const path = `/studios/game?game=${encodeURIComponent(art.projectId)}`;
      add(art.title ? `Play ${art.title}` : 'Open Game Studio', `${base}${path}`, path);
    } else if (art.kind === 'design-project' && art.projectId) {
      const path = `/design/projects/${encodeURIComponent(art.projectId)}`;
      const externalUrl = art.url && /^https?:\/\//i.test(art.url) ? art.url : `${base}${path}`;
      add(art.title ? `Preview ${art.title}` : 'Preview Design', externalUrl, art.url ? undefined : path);
    } else if (art.kind === 'motion-project' && art.projectId) {
      const path = `/editor/${encodeURIComponent(art.projectId)}`;
      add(art.title ? `Edit ${art.title}` : 'Open Motion Editor', `${base}${path}`, path);
    } else if (art.kind === 'motion-export' && (art.downloadUrl || art.url)) {
      const dl = art.downloadUrl ?? art.url;
      if (dl) add(art.title ? `Download ${art.title}` : 'Download Video', dl.startsWith('http') ? dl : `${base}${dl}`);
    } else if (art.kind === 'asset-image' || art.kind === 'asset-video' || art.kind === 'asset-audio') {
      const urls = resolveAssetMediaUrls(art.assetId, art.versionId, base);
      const dl = art.downloadUrl ?? urls.downloadUrl ?? art.previewUrl ?? urls.previewUrl ?? art.url;
      const abs = dl ? (dl.startsWith('http') ? dl : `${base}${dl}`) : undefined;
      const fallbackLabel = art.kind === 'asset-video' ? 'Download Video' : art.kind === 'asset-audio' ? 'Download Audio' : 'Download Image';
      add(art.title ? `Download ${art.title}` : fallbackLabel, abs);
    } else if (art.downloadUrl || art.previewUrl || art.url) {
      const raw = art.downloadUrl ?? art.previewUrl ?? art.url;
      const abs = raw ? (raw.startsWith('http') ? raw : `${base}${raw.startsWith('/') ? '' : '/'}${raw}`) : undefined;
      add(art.title ? `Open ${art.title}` : 'Open Deliverable', abs);
    }
  }

  const agentPath = internalAgentPath(chatId);
  add('View task', `${base}${agentPath}`, agentPath);
  return links.slice(0, 6);
}

export function buildSessionActions(
  chatId: string,
  state: string,
  approvals: ReadonlyArray<{ id: string; title: string }>,
  hasDeployableProject: boolean,
): PersonalAgentActionButton[] {
  const actions: PersonalAgentActionButton[] = [];
  if (approvals.length > 0) {
    const first = approvals[0]!;
    actions.push({ id: `approve-${first.id}`, label: 'Approve', kind: 'approve', chatId, targetId: first.id });
    actions.push({ id: `reject-${first.id}`, label: 'Reject', kind: 'reject', chatId, targetId: first.id });
  }
  if (state === 'running') {
    actions.push({ id: `stop-${chatId}`, label: 'Stop', kind: 'stop', chatId });
  }
  if (hasDeployableProject) {
    actions.push({ id: `deploy-${chatId}`, label: 'Publish live', kind: 'deploy', chatId });
  }
  actions.push({ id: `focus-${chatId}`, label: 'Focus', kind: 'focus', chatId });
  return actions.slice(0, 4);
}

export async function resolveSessionTarget(
  ctx: PersonalAgentMetaToolContext,
  target?: string,
  listCache?: ManagedSessionSummary[],
): Promise<ManagedSessionSummary | null> {
  const list = listCache ?? (await ctx.sessions.listSessions(ctx.owner));
  if (list.length === 0) return null;
  const trimmed = target?.trim();
  if (!trimmed) {
    const profile = await ctx.store.getProfile(ctx.owner);
    if (profile.activeWorkerChatId) {
      const active = list.find((s) => s.chatId === profile.activeWorkerChatId);
      if (active) return active;
    }
    return list[0] ?? null;
  }
  const indexMatch = /^#?(\d+)$/.exec(trimmed);
  if (indexMatch) {
    const idx = Number.parseInt(indexMatch[1]!, 10) - 1;
    if (idx >= 0 && idx < list.length) return list[idx]!;
  }
  const lower = trimmed.toLowerCase();
  return (
    list.find((s) => s.chatId === trimmed)
    ?? list.find((s) => s.chatId.toLowerCase().startsWith(lower))
    ?? list.find((s) => s.title.toLowerCase().includes(lower))
    ?? null
  );
}

export async function toolSessionsList(
  ctx: PersonalAgentMetaToolContext,
): Promise<MetaToolResult<ManagedSessionSummary[]>> {
  const list = await ctx.sessions.listSessions(ctx.owner);
  return {
    data: list,
    toolCall: {
      name: 'sessions_list',
      summary: `${list.length} session${list.length === 1 ? '' : 's'}`,
      ok: true,
    },
  };
}

export async function toolSessionsInspect(
  ctx: PersonalAgentMetaToolContext,
  target?: string,
): Promise<MetaToolResult<ManagedSessionDetail | null>> {
  const resolved = await resolveSessionTarget(ctx, target);
  if (!resolved) {
    return {
      data: null,
      toolCall: { name: 'sessions_inspect', summary: 'Session not found', ok: false },
    };
  }
  const detail = await ctx.sessions.inspectSession(ctx.owner, resolved.chatId);
  return {
    data: detail,
    toolCall: {
      name: 'sessions_inspect',
      summary: detail ? `${detail.title} (${detail.state})` : 'Not found',
      ok: Boolean(detail),
    },
  };
}

export async function toolSessionsSearch(
  ctx: PersonalAgentMetaToolContext,
  query: string,
): Promise<MetaToolResult<ManagedSessionSummary[]>> {
  const q = query.trim();
  const matches = q ? await ctx.sessions.searchSessions(ctx.owner, q) : await ctx.sessions.listSessions(ctx.owner);
  return {
    data: matches,
    toolCall: {
      name: 'sessions_search',
      summary: `${matches.length} match${matches.length === 1 ? '' : 'es'} for "${q.slice(0, 32)}"`,
      ok: true,
    },
  };
}

export async function toolSessionsCreateAndRun(
  ctx: PersonalAgentMetaToolContext,
  input: {
    title: string;
    text: string;
    requestId: string;
    platform?: ChannelPlatform;
    channelId?: string;
    model?: string;
    paidGenerationPolicy?: 'auto' | 'ask' | 'forbid';
    attachments?: ChannelUploadedAttachment[];
    persona?: string;
  },
): Promise<MetaToolResult<ChannelSuperAgentTurnResult>> {
  const memories = await ctx.store.listMemories(ctx.owner);
  const result = await ctx.sessions.createAndRunSession(ctx.owner, {
    title: input.title,
    text: input.text,
    hiddenInstructions: buildWorkerHiddenInstructions(memories, input.platform, input.persona),
    requestId: input.requestId,
    model: input.model,
    paidGenerationPolicy: input.paidGenerationPolicy,
    channelId: input.channelId,
    attachments: input.attachments,
  });
  await ctx.store.updateProfile(ctx.owner, { activeWorkerChatId: result.chatId });
  return {
    data: result,
    toolCall: {
      name: 'sessions_create_and_run',
      summary: `Started ${result.chatId.slice(0, 8)} (${result.state})`,
      ok: result.state !== 'failed',
    },
  };
}

export async function toolSessionsSend(
  ctx: PersonalAgentMetaToolContext,
  input: {
    chatId: string;
    title?: string;
    text: string;
    requestId: string;
    platform?: ChannelPlatform;
    channelId?: string;
    model?: string;
    paidGenerationPolicy?: 'auto' | 'ask' | 'forbid';
    attachments?: ChannelUploadedAttachment[];
    persona?: string;
  },
): Promise<MetaToolResult<ChannelSuperAgentTurnResult>> {
  const memories = await ctx.store.listMemories(ctx.owner);
  const result = await ctx.sessions.sendToSession(ctx.owner, {
    chatId: input.chatId,
    title: input.title,
    text: input.text,
    hiddenInstructions: buildWorkerHiddenInstructions(memories, input.platform, input.persona),
    requestId: input.requestId,
    model: input.model,
    paidGenerationPolicy: input.paidGenerationPolicy,
    channelId: input.channelId,
    attachments: input.attachments,
  });
  await ctx.store.updateProfile(ctx.owner, { activeWorkerChatId: result.chatId });
  return {
    data: result,
    toolCall: {
      name: 'sessions_send',
      summary: `Continued ${result.chatId.slice(0, 8)} (${result.state})`,
      ok: result.state !== 'failed',
    },
  };
}

export async function toolSessionsControl(
  ctx: PersonalAgentMetaToolContext,
  input: {
    chatId: string;
    action: 'stop' | 'approve' | 'reject';
    approvalId?: string;
  },
): Promise<MetaToolResult<{ ok: boolean; message: string; turnResult?: ChannelSuperAgentTurnResult }>> {
  if (input.action === 'stop') {
    await ctx.sessions.stopSession(ctx.owner, input.chatId);
    return {
      data: { ok: true, message: `Stopped session ${input.chatId.slice(0, 8)}.` },
      toolCall: { name: 'sessions_control', summary: `stop ${input.chatId.slice(0, 8)}`, ok: true },
    };
  }
  const detail = await ctx.sessions.inspectSession(ctx.owner, input.chatId);
  const targetApproval = input.approvalId
    ? detail?.approvals.find((a) => a.id === input.approvalId) ?? detail?.approvals[0]
    : detail?.approvals[0];
  if (!targetApproval) {
    return {
      data: { ok: false, message: 'No pending approval found for that session.' },
      toolCall: { name: 'sessions_control', summary: 'No pending approval', ok: false },
    };
  }
  const accepted = input.action === 'approve';
  const updated = await ctx.sessions.answerSessionApproval(
    ctx.owner,
    input.chatId,
    targetApproval.id,
    accepted,
  );
  return {
    data: {
      ok: true,
      message: `${accepted ? 'Approved' : 'Rejected'} "${targetApproval.title}".`,
      turnResult: updated,
    },
    toolCall: {
      name: 'sessions_control',
      summary: `${input.action} ${targetApproval.title.slice(0, 28)}`,
      ok: true,
    },
  };
}

export async function toolSessionsRename(
  ctx: PersonalAgentMetaToolContext,
  chatId: string,
  title: string,
): Promise<MetaToolResult<boolean>> {
  const cleaned = title.trim().slice(0, 80);
  if (!cleaned) {
    return {
      data: false,
      toolCall: { name: 'sessions_rename', summary: 'Empty title', ok: false },
    };
  }
  const ok = await ctx.sessions.renameSession(ctx.owner, chatId, cleaned);
  return {
    data: ok,
    toolCall: {
      name: 'sessions_rename',
      summary: ok ? `Renamed to "${cleaned.slice(0, 28)}"` : 'Session not found',
      ok,
    },
  };
}

function resolveDeployTarget(
  detail: ManagedSessionDetail,
  requestedKind?: ChannelDeployTargetKind,
): { targetKind: ChannelDeployTargetKind; projectId: string } | null {
  const kindMap: Record<string, ChannelDeployTargetKind> = {
    'game-project': 'game',
    'design-project': 'design',
    'motion-project': 'motion',
  };
  const reversed = [...detail.artifacts].reverse();
  for (const art of reversed) {
    const mapped = kindMap[art.kind];
    if (!mapped || !art.projectId) continue;
    if (!requestedKind || requestedKind === mapped) {
      return { targetKind: mapped, projectId: art.projectId };
    }
  }
  if (detail.latestProjectKind && detail.latestProjectId) {
    if (!requestedKind || requestedKind === detail.latestProjectKind) {
      return { targetKind: detail.latestProjectKind, projectId: detail.latestProjectId };
    }
  }
  return null;
}

export async function toolWorkspacePublish(
  ctx: PersonalAgentMetaToolContext,
  input: {
    chatId?: string;
    targetKind?: ChannelDeployTargetKind;
    requireApproval?: boolean;
    channelPlatform?: ChannelPlatform;
  },
): Promise<MetaToolResult<ChannelDeployResult | { status: 'error'; message: string }>> {
  if (!ctx.deploy) {
    return {
      data: { status: 'error', message: 'Publishing is not configured on this server.' },
      toolCall: { name: 'workspace_publish', summary: 'Deploy unavailable', ok: false },
    };
  }
  let targetDetail: ManagedSessionDetail | null = null;
  if (input.chatId) {
    targetDetail = await ctx.sessions.inspectSession(ctx.owner, input.chatId);
  } else {
    const list = await ctx.sessions.listSessions(ctx.owner);
    const active = await resolveSessionTarget(ctx, undefined, list);
    if (active) targetDetail = await ctx.sessions.inspectSession(ctx.owner, active.chatId);
    if (!targetDetail || !resolveDeployTarget(targetDetail, input.targetKind)) {
      for (const s of list) {
        if (input.targetKind && s.latestProjectKind !== input.targetKind) continue;
        if (s.latestProjectKind && s.latestProjectId) {
          targetDetail = await ctx.sessions.inspectSession(ctx.owner, s.chatId);
          if (targetDetail && resolveDeployTarget(targetDetail, input.targetKind)) break;
        }
      }
    }
  }

  const target = targetDetail ? resolveDeployTarget(targetDetail, input.targetKind) : null;
  if (!target) {
    return {
      data: {
        status: 'error',
        message: 'There is no finished game, website, or video to publish yet. Ask me to build one first, or select an existing session from the right panel.',
      },
      toolCall: { name: 'workspace_publish', summary: 'No deployable project', ok: false },
    };
  }

  const res = await ctx.deploy.publishProject(ctx.owner, {
    targetKind: target.targetKind,
    projectId: target.projectId,
    requireApproval: Boolean(input.requireApproval),
    channelPlatform: input.channelPlatform ?? 'feishu',
  });
  return {
    data: res,
    toolCall: {
      name: 'workspace_publish',
      summary: `${target.targetKind} ${res.status}`,
      ok: res.status === 'published' || res.status === 'approval_required',
    },
  };
}

export async function toolMemoryList(
  ctx: PersonalAgentMetaToolContext,
): Promise<MetaToolResult<{ items: PersonalAgentMemoryItem[]; limits: ReturnType<typeof computePersonalAgentMemoryLimits> }>> {
  const items = await ctx.store.listMemories(ctx.owner);
  const limits = computePersonalAgentMemoryLimits(items);
  return {
    data: { items, limits },
    toolCall: {
      name: 'memory_list',
      summary: `${items.length} saved note${items.length === 1 ? '' : 's'}`,
      ok: true,
    },
  };
}

async function appendAuditBestEffort(
  ctx: PersonalAgentMetaToolContext,
  entry: Parameters<PersonalAgentStorePort['appendAuditLog']>[1],
): Promise<void> {
  try {
    await ctx.store.appendAuditLog(ctx.owner, entry);
  } catch (err) {
    console.warn('[personal-agent] Best-effort audit write failed:', err instanceof Error ? err.message : err);
  }
}

export async function toolMemoryUpsert(
  ctx: PersonalAgentMetaToolContext,
  input: { scope: PersonalAgentMemoryScope; key: string; content: string },
): Promise<MetaToolResult<PersonalAgentMemoryItem>> {
  const scrubbed = redactSensitiveSecrets(input.content);
  const saved = await ctx.store.upsertMemory(ctx.owner, {
    ...input,
    content: scrubbed.text,
  });
  if (scrubbed.redactedCount > 0) {
    await appendAuditBestEffort(ctx, {
      action: 'security.secret_redacted',
      actorSource: 'agent',
      targetId: saved.id,
      outcome: 'redacted',
      detail: { surface: 'memory', kinds: scrubbed.kinds, count: scrubbed.redactedCount },
    });
  }
  return {
    data: saved,
    toolCall: {
      name: 'memory_upsert',
      summary: scrubbed.redactedCount > 0 ? `Saved ${saved.key} (redacted)` : `Saved ${saved.key}`,
      ok: true,
    },
  };
}

export async function toolMemoryDelete(
  ctx: PersonalAgentMetaToolContext,
  idOrKey: string,
): Promise<MetaToolResult<boolean>> {
  const deleted = await ctx.store.deleteMemory(ctx.owner, idOrKey);
  return {
    data: deleted,
    toolCall: {
      name: 'memory_delete',
      summary: deleted ? `Removed "${idOrKey.slice(0, 28)}"` : 'Note not found',
      ok: deleted,
    },
  };
}

function sanitizeHitForModel(hit: PersonalAgentHistoryHit): {
  hit: PersonalAgentHistoryHit;
  flagged: boolean;
  signals: string[];
} {
  const redactedSnippet = redactSensitiveSecrets(hit.snippet);
  const sanitizedSnippet = sanitizeRecalledTextForPrompt(redactedSnippet.text);
  const titleRes = hit.title ? sanitizeRecalledTextForPrompt(redactSensitiveSecrets(hit.title).text) : null;
  const signals = [...new Set([...sanitizedSnippet.signals, ...(titleRes?.signals ?? [])])];
  return {
    hit: {
      ...hit,
      snippet: sanitizedSnippet.text,
      ...(titleRes ? { title: titleRes.text } : {}),
    },
    flagged: signals.length > 0,
    signals,
  };
}

function serializeRecallMessage(msg: PersonalAgentMessage): {
  item: {
    messageId: string;
    createdAt: string;
    role: PersonalAgentMessage['role'];
    origin: string;
    title?: string;
    text: string;
    workerChatId?: string;
    artifacts?: Array<{ kind: string; title?: string; url?: string }>;
    links?: Array<{ label: string; url: string }>;
  };
  flagged: boolean;
  signals: string[];
} {
  const rawText = msg.text.trim();
  const maxChars = 1200;
  const clipped = rawText.length > maxChars ? `${rawText.slice(0, maxChars)}…` : rawText;
  const redacted = redactSensitiveSecrets(clipped);
  const sanitized = sanitizeRecalledTextForPrompt(redacted.text);
  const titleRes = msg.title ? sanitizeRecalledTextForPrompt(redactSensitiveSecrets(msg.title).text) : null;
  const signals = [...new Set([...sanitized.signals, ...(titleRes?.signals ?? [])])];
  return {
    item: {
      messageId: msg.id,
      createdAt: msg.createdAt,
      role: msg.role,
      origin: formatMessageOrigin(msg.source),
      ...(titleRes ? { title: titleRes.text } : {}),
      text: sanitized.text,
      ...(msg.source.workerChatId || msg.activeWorkerChatId
        ? { workerChatId: msg.source.workerChatId ?? msg.activeWorkerChatId ?? undefined }
        : {}),
      ...(msg.artifacts && msg.artifacts.length > 0
        ? { artifacts: msg.artifacts.slice(0, 4).map((a) => ({ kind: a.kind, title: a.title, url: a.url ?? a.previewUrl ?? a.downloadUrl })) }
        : {}),
      ...(msg.links && msg.links.length > 0
        ? { links: msg.links.slice(0, 4).map((l) => ({ label: l.label, url: l.url })) }
        : {}),
    },
    flagged: signals.length > 0,
    signals,
  };
}

export async function toolHistorySearch(
  ctx: PersonalAgentMetaToolContext,
  input: PersonalAgentHistorySearchOptions,
): Promise<MetaToolResult<{
  query: string;
  totalMatches: number;
  untrustedHistoricalData: true;
  flaggedInjectionCount: number;
  hits: PersonalAgentHistoryHit[];
}>> {
  const rawHits = await ctx.store.searchMessages(ctx.owner, input);
  let flaggedInjectionCount = 0;
  const allSignals = new Set<string>();
  const hits = rawHits.map((h) => {
    const clean = sanitizeHitForModel(h);
    if (clean.flagged) {
      flaggedInjectionCount += 1;
      for (const s of clean.signals) allSignals.add(s);
    }
    return clean.hit;
  });
  if (flaggedInjectionCount > 0) {
    await appendAuditBestEffort(ctx, {
      action: 'security.injection_flagged',
      actorSource: 'agent',
      outcome: 'redacted',
      detail: { tool: 'history_search', count: flaggedInjectionCount, signals: [...allSignals] },
    });
  }
  const label = input.query.trim() || input.platform || input.role || 'archive';
  return {
    data: {
      query: input.query,
      totalMatches: hits.length,
      untrustedHistoricalData: true,
      flaggedInjectionCount,
      hits,
    },
    toolCall: {
      name: 'history_search',
      summary: `${hits.length} match${hits.length === 1 ? '' : 'es'} for "${label.slice(0, 24)}"`,
      ok: true,
    },
  };
}

export async function toolHistoryRead(
  ctx: PersonalAgentMetaToolContext,
  input: {
    aroundMessageId?: string;
    beforeMessageId?: string;
    afterMessageId?: string;
    limit?: number;
  },
): Promise<MetaToolResult<{
  targetFound: boolean;
  untrustedHistoricalData: true;
  flaggedInjectionCount: number;
  messages: ReturnType<typeof serializeRecallMessage>['item'][];
  hasBefore: boolean;
  hasAfter: boolean;
  oldestMessageId: string | null;
  newestMessageId: string | null;
  totalMessages: number;
}>> {
  const safeLimit = Math.max(1, Math.min(20, Math.floor(input.limit ?? 8)));
  const finalize = async (
    rawMessages: PersonalAgentMessage[],
    meta: {
      targetFound: boolean;
      hasBefore: boolean;
      hasAfter: boolean;
      oldestMessageId: string | null;
      newestMessageId: string | null;
      totalMessages: number;
    },
  ) => {
    let flaggedInjectionCount = 0;
    const allSignals = new Set<string>();
    const messages = rawMessages.map((m) => {
      const clean = serializeRecallMessage(m);
      if (clean.flagged) {
        flaggedInjectionCount += 1;
        for (const s of clean.signals) allSignals.add(s);
      }
      return clean.item;
    });
    if (flaggedInjectionCount > 0) {
      await appendAuditBestEffort(ctx, {
        action: 'security.injection_flagged',
        actorSource: 'agent',
        outcome: 'redacted',
        detail: { tool: 'history_read', count: flaggedInjectionCount, signals: [...allSignals] },
      });
    }
    return {
      data: {
        ...meta,
        untrustedHistoricalData: true as const,
        flaggedInjectionCount,
        messages,
      },
      toolCall: {
        name: 'history_read',
        summary: meta.targetFound
          ? `Loaded ${messages.length} message${messages.length === 1 ? '' : 's'}`
          : 'Message not found',
        ok: meta.targetFound,
      },
    };
  };

  if (input.aroundMessageId?.trim()) {
    const radius = Math.max(1, Math.min(10, Math.ceil(safeLimit / 2)));
    const around = await ctx.store.listMessagesAround(ctx.owner, input.aroundMessageId.trim(), radius);
    return finalize(around.messages, {
      targetFound: around.targetFound,
      hasBefore: around.hasBefore,
      hasAfter: around.hasAfter,
      oldestMessageId: around.oldestMessageId,
      newestMessageId: around.newestMessageId,
      totalMessages: around.totalMessages,
    });
  }

  const page = await ctx.store.listMessagesPage(ctx.owner, {
    beforeId: input.beforeMessageId?.trim() || undefined,
    afterId: input.afterMessageId?.trim() || undefined,
    limit: safeLimit,
  });
  return finalize(page.messages, {
    targetFound: page.messages.length > 0,
    hasBefore: input.beforeMessageId ? page.hasMore : Boolean(input.afterMessageId && page.messages.length > 0) || page.hasMore,
    hasAfter: input.afterMessageId ? page.hasMore : Boolean(input.beforeMessageId && page.messages.length > 0),
    oldestMessageId: page.oldestMessageId,
    newestMessageId: page.newestMessageId,
    totalMessages: page.totalMessages,
  });
}

export async function toolRecallUnified(
  ctx: PersonalAgentMetaToolContext,
  input: {
    query: string;
    platform?: string;
    since?: string;
    until?: string;
    limit?: number;
  },
): Promise<MetaToolResult<PersonalAgentUnifiedRecallResult>> {
  const query = input.query.trim();
  const needle = query.toLowerCase();
  const limit = Math.max(1, Math.min(15, Math.floor(input.limit ?? 6)));

  const [allMemories, sessions, allCompactions, rawHits] = await Promise.all([
    ctx.store.listMemories(ctx.owner),
    needle ? ctx.sessions.searchSessions(ctx.owner, query) : ctx.sessions.listSessions(ctx.owner),
    ctx.store.listCompactions(ctx.owner),
    ctx.store.searchMessages(ctx.owner, {
      query,
      platform: input.platform,
      since: input.since,
      until: input.until,
      limit,
    }),
  ]);

  const matchedMemories = needle
    ? allMemories.filter((m) =>
        m.key.toLowerCase().includes(needle) || m.content.toLowerCase().includes(needle),
      )
    : allMemories.slice(0, 6);

  const matchedChapters = (needle
    ? allCompactions.filter((c) =>
        c.summary.toLowerCase().includes(needle) || (c.focus?.toLowerCase().includes(needle) ?? false),
      )
    : allCompactions
  ).slice(-4).map((c) => ({
    ...c,
    summary: sanitizeRecalledTextForPrompt(redactSensitiveSecrets(c.summary).text).text,
  }));

  let flaggedInjectionCount = 0;
  const allSignals = new Set<string>();
  const messages = rawHits.map((h) => {
    const clean = sanitizeHitForModel(h);
    if (clean.flagged) {
      flaggedInjectionCount += 1;
      for (const s of clean.signals) allSignals.add(s);
    }
    return clean.hit;
  });

  if (flaggedInjectionCount > 0) {
    await appendAuditBestEffort(ctx, {
      action: 'security.injection_flagged',
      actorSource: 'agent',
      outcome: 'redacted',
      detail: { tool: 'recall_unified', count: flaggedInjectionCount, signals: [...allSignals] },
    });
  }

  const totalMatches = matchedMemories.length + sessions.length + matchedChapters.length + messages.length;
  return {
    data: {
      query,
      ...(input.platform ? { platform: input.platform } : {}),
      memories: matchedMemories.slice(0, 6),
      sessions: sessions.slice(0, 6),
      compactionChapters: matchedChapters,
      messages,
      flaggedInjectionCount,
    },
    toolCall: {
      name: 'recall_unified',
      summary: `${totalMatches} match${totalMatches === 1 ? '' : 'es'} across memory, sessions & archive`,
      ok: true,
    },
  };
}

export async function toolHistoryTimeline(
  ctx: PersonalAgentMetaToolContext,
  limit = 12,
): Promise<MetaToolResult<{
  totalMessages: number;
  archivedMessages: number;
  hotMessages: number;
  compactedThroughMessageId: string | null;
  compactedMessageCount: number;
  oldestTimestamp: string | null;
  newestTimestamp: string | null;
  chapters: PersonalAgentCompactionSummary[];
}>> {
  const [counts, profile, compactions, oldestPage, newestPage] = await Promise.all([
    ctx.store.countMessages(ctx.owner),
    ctx.store.getProfile(ctx.owner),
    ctx.store.listCompactions(ctx.owner),
    ctx.store.listMessagesPage(ctx.owner, { limit: 1 }),
    ctx.store.listMessagesPage(ctx.owner, { limit: 1 }),
  ]);
  const all = counts.total > 1 ? await ctx.store.listAllMessages(ctx.owner) : newestPage.messages;
  const oldestTimestamp = all[0]?.createdAt ?? oldestPage.messages[0]?.createdAt ?? null;
  const newestTimestamp = all[all.length - 1]?.createdAt ?? newestPage.messages[0]?.createdAt ?? null;
  const safeLimit = Math.max(1, Math.min(30, Math.floor(limit)));
  const chapters = compactions.slice(-safeLimit);
  return {
    data: {
      totalMessages: counts.total,
      archivedMessages: counts.archived,
      hotMessages: counts.hot,
      compactedThroughMessageId: profile.compactedThroughMessageId ?? null,
      compactedMessageCount: profile.compactedMessageCount ?? 0,
      oldestTimestamp,
      newestTimestamp,
      chapters,
    },
    toolCall: {
      name: 'history_timeline',
      summary: `${counts.total} msgs · ${chapters.length} chapter${chapters.length === 1 ? '' : 's'}`,
      ok: true,
    },
  };
}
