import { randomUUID } from 'node:crypto';
import {
  CHANNEL_SLASH_COMMANDS,
  PERSONAL_AGENT_SESSION_ID,
  type ChannelSimulateResult,
} from '../../shared/channels.ts';
import { DEFAULT_PERSONAL_AGENT_NAME } from '../../shared/personal-agent.ts';
import { getChannelAdapter } from './adapters/index.ts';
import {
  buildOpenDesignCtaLinks,
  buildOpenDesignMinimalPortals,
  buildOpenDesignStudioPortals,
  humanizeChannelLinkLabel,
  isGreetingOrCapabilityPrompt,
  OPENDESIGN_BRAND,
} from './brand.ts';
import { generatePairingCode } from './crypto.ts';
import { downloadInboundAttachment, type SafeDownloadOptions } from './attachment-downloader.ts';
import { createChannelInteraction, isChinesePrompt } from './interaction.ts';
import type {
  PersonalAgentChannelPort,
} from './personal-agent-port.ts';
import type {
  ChannelAdapter,
  ChannelArtifactSummary,
  ChannelCollaborationPort,
  ChannelCoordinatorPort,
  ChannelDeployPort,
  ChannelDeployTargetKind,
  ChannelLogger,
  ChannelOwner,
  ChannelStorePort,
  ChannelSuperAgentRunner,
  ChannelSuperAgentTurnResult,
  ChannelUploadedAttachment,
  DecryptedChannel,
  InboundChannelEvent,
  OutboundChannelMessage,
  OutboundLinkItem,
  OutboundMediaItem,
} from './types.ts';

const MAX_MEDIA_BYTES = 15 * 1024 * 1024;
const MAX_MEDIA_COUNT = 3;
const PAIRING_TTL_MS = 24 * 60 * 60 * 1000;

export type ChannelActorAction = 'read' | 'write' | 'invite' | 'deploy_read' | 'deploy_write';

export type ChannelRouterDeps = {
  store: ChannelStorePort;
  coordinator: ChannelCoordinatorPort;
  runner: ChannelSuperAgentRunner;
  deploy?: ChannelDeployPort;
  collaboration?: ChannelCollaborationPort;
  personalAgent?: PersonalAgentChannelPort;
  authorizeActor?: (
    owner: ChannelOwner,
    event: InboundChannelEvent,
    action: ChannelActorAction,
  ) => Promise<{ allowed: boolean; role?: string; reason?: string }>;
  dnsLookup?: SafeDownloadOptions['dnsLookup'];
  publicOrigin: string;
  previewOrigin?: string;
  logger?: ChannelLogger;
  fetchImpl?: typeof fetch;
};

type ParsedCommand = {
  command: string;
  args: string;
};

function parseSlashCommand(text: string): ParsedCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = /^\/([a-zA-Z][a-zA-Z0-9_-]{0,31})(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  return {
    command: match[1]!.toLowerCase(),
    args: (match[2] ?? '').trim(),
  };
}

function ownerOf(channel: DecryptedChannel): ChannelOwner {
  return { workspaceId: channel.workspaceId, ownerId: channel.ownerId };
}

function sanitizeSessionContextMeta(meta?: Record<string, unknown>): Record<string, unknown> | null {
  if (!meta) return null;
  const clean: Record<string, unknown> = {};
  let hasContextToken = false;
  for (const [k, v] of Object.entries(meta)) {
    if (k === 'contextToken' && typeof v === 'string' && v.length > 0) {
      hasContextToken = true;
      continue;
    }
    if (/token|secret|password|key|contextAccountScope|contextPeerId/i.test(k)) continue;
    clean[k] = v;
  }
  if (hasContextToken) {
    clean.hasContextToken = true;
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

function absoluteUrl(raw: string | undefined, publicOrigin: string, previewOrigin?: string): string | undefined {
  if (!raw) return undefined;
  if (/^https?:\/\//i.test(raw)) return raw;
  const base = raw.startsWith('/design-preview/') || raw.startsWith('/share/')
    ? (previewOrigin || publicOrigin)
    : publicOrigin;
  try {
    return new URL(raw, base).toString();
  } catch {
    return undefined;
  }
}

function resolveProjectTargetFromArtifacts(
  artifacts: readonly ChannelArtifactSummary[],
  requestedKind?: ChannelDeployTargetKind,
  requestedProjectId?: string,
): { targetKind: ChannelDeployTargetKind; projectId: string } | null {
  if (requestedProjectId) {
    return {
      targetKind: requestedKind ?? 'game',
      projectId: requestedProjectId,
    };
  }
  const kindMap: Record<string, ChannelDeployTargetKind> = {
    'game-project': 'game',
    'design-project': 'design',
    'motion-project': 'motion',
  };
  const reversed = [...artifacts].reverse();
  for (const art of reversed) {
    const mapped = kindMap[art.kind];
    if (!mapped || !art.projectId) continue;
    if (!requestedKind || requestedKind === mapped) {
      return { targetKind: mapped, projectId: art.projectId };
    }
  }
  return null;
}

function buildHiddenInstructions(channel: DecryptedChannel): string {
  const formatHint = channel.platform === 'feishu'
    ? 'Format replies cleanly for Feishu interactive cards with concise headings, bullets, and compact tables.'
    : channel.platform === 'discord'
      ? 'Format replies cleanly for Discord with concise Markdown and code blocks.'
      : 'Format replies cleanly for Slack mrkdwn with concise bullets and code blocks.';
  return [
    `You are the OpenDesign Super Agent (${OPENDESIGN_BRAND.slogan} — ${OPENDESIGN_BRAND.ossPositioningEn}), responding through an external ${channel.platform} channel.`,
    `When greeting users or explaining what you can do, introduce OpenDesign concisely across Design Studio (UI, sites, posters, decks), Motion Studio (AI video, motion & audio), and Game Studio / OpenGame (playable 2D/3D games) without competitor comparisons or unprompted promotional links.`,
    formatHint,
    'Use the full suite of available OpenDesign MCP tools (image, video, audio, 3D, website/design, and game creation).',
    'Always present every created or updated deliverable with opendesign_present so preview links and media attachments reach the user.',
    'When the user asks to deploy or share a public link, tell them they can run /deploy right here after the project is ready.',
    'When the user asks to invite collaborators, tell them they can run /invite right here.',
  ].join(' ');
}

function formatArtifactsLinks(
  result: ChannelSuperAgentTurnResult,
  publicOrigin: string,
  previewOrigin?: string,
  isZh = false,
): OutboundLinkItem[] {
  const links: OutboundLinkItem[] = [];
  const seen = new Set<string>();
  const add = (label: string, url: string | undefined) => {
    if (!url || seen.has(url) || !/^https?:\/\//i.test(url)) return;
    seen.add(url);
    links.push({ label: humanizeChannelLinkLabel(label, url, isZh), url });
  };

  for (const art of result.artifacts) {
    if (art.kind === 'game-project' && art.projectId) {
      add(
        art.title ? `Play ${art.title}` : 'Open Game Studio',
        `${publicOrigin.replace(/\/+$/, '')}/studios/game?game=${encodeURIComponent(art.projectId)}`,
      );
    } else if (art.kind === 'design-project' && art.projectId) {
      const preview = absoluteUrl(art.url, publicOrigin, previewOrigin);
      add(
        art.title ? `Preview ${art.title}` : 'Preview Website / Design',
        preview ?? `${publicOrigin.replace(/\/+$/, '')}/design/projects/${encodeURIComponent(art.projectId)}`,
      );
    } else if (art.kind === 'motion-project' && art.projectId) {
      const sessionQuery = art.sessionId ? `?session=${encodeURIComponent(art.sessionId)}` : '';
      add(
        art.title ? `Edit ${art.title}` : 'Open Motion Editor',
        `${publicOrigin.replace(/\/+$/, '')}/editor/${encodeURIComponent(art.projectId)}${sessionQuery}`,
      );
    } else if (art.kind === 'motion-export') {
      add(art.title ? `Download ${art.title}` : 'Download Video', absoluteUrl(art.downloadUrl ?? art.url, publicOrigin, previewOrigin));
    } else if (art.kind === 'asset-image' || art.kind === 'asset-video' || art.kind === 'asset-audio') {
      const assetPath = art.assetId && art.versionId
        ? `/motion-api/assets/${encodeURIComponent(art.assetId)}/versions/${encodeURIComponent(art.versionId)}/file?download=1`
        : undefined;
      const fallbackLabel = art.kind === 'asset-video' ? 'Download Video' : art.kind === 'asset-audio' ? 'Download Audio' : 'Download Image';
      add(
        art.title ? `Download ${art.title}` : fallbackLabel,
        absoluteUrl(art.downloadUrl ?? art.previewUrl ?? art.url ?? assetPath, publicOrigin, previewOrigin),
      );
    } else if (art.downloadUrl || art.url) {
      add(
        art.title ? `Open ${art.title}` : 'Open Deliverable',
        absoluteUrl(art.downloadUrl ?? art.url, publicOrigin, previewOrigin),
      );
    }
  }

  add(
    isZh ? '查看 OpenDesign 任务' : 'View OpenDesign Tasks',
    `${publicOrigin.replace(/\/+$/, '')}/agent/${encodeURIComponent(result.chatId)}`,
  );
  return buildOpenDesignCtaLinks(publicOrigin, isZh, links, {
    includeCloud: result.artifacts.length === 0,
    maxButtons: result.artifacts.length === 0 ? 3 : 4,
  });
}

async function resolveMediaForReply(
  deps: ChannelRouterDeps,
  owner: ChannelOwner,
  chatId: string,
  artifacts: readonly ChannelArtifactSummary[],
): Promise<OutboundMediaItem[]> {
  if (!deps.runner.readArtifactBytes || !chatId) return [];
  const media: OutboundMediaItem[] = [];
  const seen = new Set<string>();
  const deduped = artifacts.filter((a) => {
    const key = a.assetId && a.versionId ? `${a.assetId}:${a.versionId}` : a.id;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return (
      a.kind === 'asset-image'
      || a.kind === 'asset-video'
      || a.kind === 'asset-audio'
      || a.kind === 'motion-export'
      || ((a.kind === 'presentation-deck' || a.kind === 'file') && Boolean(a.assetId && a.versionId))
    );
  });
  for (const art of deduped.slice(-MAX_MEDIA_COUNT)) {
    try {
      const loaded = await deps.runner.readArtifactBytes(owner, chatId, art);
      if (!loaded || loaded.bytes.byteLength === 0 || loaded.bytes.byteLength > MAX_MEDIA_BYTES) continue;
      const kind: OutboundMediaItem['kind'] = art.kind === 'asset-video' || art.kind === 'motion-export'
        ? 'video'
        : art.kind === 'asset-audio'
          ? 'audio'
          : art.kind === 'asset-image'
            ? 'image'
            : 'file';
      media.push({
        kind,
        filename: loaded.filename,
        mimeType: loaded.mimeType,
        bytes: loaded.bytes,
      });
    } catch {
      // Skip unreadable artifacts without failing the text reply.
    }
  }
  return media;
}

export function createChannelRouter(deps: ChannelRouterDeps) {
  const { store, coordinator, runner, deploy, collaboration, publicOrigin, previewOrigin, logger } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const chatTurnSeq = new Map<string, number>();

  async function uploadInboundAttachments(
    owner: ChannelOwner,
    inbound: InboundChannelEvent,
    chatId?: string,
  ): Promise<ChannelUploadedAttachment[]> {
    const uploaded: ChannelUploadedAttachment[] = [];
    if (!runner.uploadAttachment || !inbound.attachments || inbound.attachments.length === 0) {
      return uploaded;
    }
    for (const att of inbound.attachments.slice(0, 4)) {
      try {
        let bytes = att.bytes;
        if (!bytes && att.url && /^https:\/\//i.test(att.url)) {
          bytes = await downloadInboundAttachment(att.url, { fetchImpl, dnsLookup: deps.dnsLookup });
        }
        if (bytes) {
          const saved = await runner.uploadAttachment(owner, {
            chatId,
            filename: att.filename,
            mimeType: att.mimeType,
            bytes,
          });
          uploaded.push(saved);
        }
      } catch {
        // Non-fatal: continue turn even if an attachment fails to upload.
      }
    }
    return uploaded;
  }

  async function emitReplies(
    channel: DecryptedChannel,
    event: InboundChannelEvent,
    messages: OutboundChannelMessage[],
    dryRun: boolean,
    adapter: ChannelAdapter,
    superAgentChatId?: string,
  ): Promise<ChannelSimulateResult['replies']> {
    const out: ChannelSimulateResult['replies'] = [];
    for (const msg of messages) {
      out.push({
        ...(msg.title ? { title: msg.title } : {}),
        text: msg.text,
        ...(msg.links && msg.links.length > 0 ? { links: msg.links } : {}),
        ...(msg.media && msg.media.length > 0 ? { mediaCount: msg.media.length } : {}),
        ...(msg.actions && msg.actions.length > 0 ? { actions: msg.actions } : {}),
      });
      if (!dryRun) {
        try {
          const sendRes = await adapter.sendMessage(channel, msg, fetchImpl);
          await store.recordMessage({
            channelId: channel.id,
            direction: 'outbound',
            externalChatId: event.chatId,
            externalSenderId: event.senderId,
            superAgentChatId: superAgentChatId ?? null,
            summary: msg.text.slice(0, 400),
            status: sendRes?.deliveryStage === 'provider_accepted' ? 'accepted' : 'sent',
          });
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : 'Failed to deliver reply';
          logger?.warn('Channel outbound delivery failed', { channelId: channel.id, platform: channel.platform, error: errMsg });
          await store.recordMessage({
            channelId: channel.id,
            direction: 'outbound',
            externalChatId: event.chatId,
            externalSenderId: event.senderId,
            superAgentChatId: superAgentChatId ?? null,
            summary: msg.text.slice(0, 400),
            status: 'failed',
            error: errMsg,
          });
        }
      }
    }
    return out;
  }

  async function formatTurnResult(
    owner: ChannelOwner,
    event: InboundChannelEvent,
    result: ChannelSuperAgentTurnResult,
    dryRun: boolean,
  ): Promise<OutboundChannelMessage> {
    const baseMeta = event.contextMeta;
    const isZh = isChinesePrompt(event.text) || isChinesePrompt(result.assistantText);
    if (result.state === 'waiting' && result.approvals.length > 0) {
      const approval = result.approvals[0]!;
      const creditLine = approval.estimatedCredits !== undefined
        ? (isZh ? `\n预计消耗积分：${approval.estimatedCredits}` : `\nEstimated credits: ${approval.estimatedCredits}`)
        : '';
      return {
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title: isZh ? 'OpenDesign · 待确认' : 'OpenDesign · Confirm',
        subtitle: approval.target ? approval.target : undefined,
        statusLabel: isZh ? '待确认' : 'Confirm',
        cardTone: 'approval',
        text: isZh
          ? `${approval.title}${approval.target ? `（${approval.target}）` : ''}${creditLine}\n\n回复 /approve 确认继续，或 /reject 取消。`
          : `${approval.title}${approval.target ? ` (${approval.target})` : ''}${creditLine}\n\nReply /approve to continue or /reject to cancel.`,
        footer: isZh ? '确认前不会扣费或修改内容' : 'Nothing runs or changes until you confirm.',
        actions: [
          { id: approval.id, label: isZh ? '确认继续' : 'Confirm', kind: 'approve' },
          { id: approval.id, label: isZh ? '取消' : 'Cancel', kind: 'reject' },
        ],
        links: [{ label: isZh ? '查看任务' : 'View Task', url: `${publicOrigin.replace(/\/+$/, '')}/agent/${encodeURIComponent(result.chatId)}` }],
        contextMeta: baseMeta,
      };
    }

    if (result.state === 'failed') {
      return {
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title: isZh ? 'OpenDesign · 需处理' : 'OpenDesign · Needs Attention',
        statusLabel: isZh ? '需处理' : 'Attention',
        cardTone: 'error',
        text: result.error || (isZh ? '暂时无法完成这个请求。' : 'Could not finish this request.'),
        footer: isZh ? '可直接重试，或补充更多细节再试一次' : 'Try again or share a bit more detail.',
        links: [{ label: isZh ? '查看任务' : 'View Task', url: `${publicOrigin.replace(/\/+$/, '')}/agent/${encodeURIComponent(result.chatId)}` }],
        contextMeta: baseMeta,
      };
    }

    if (result.state === 'cancelled') {
      return {
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title: isZh ? 'OpenDesign · 已停止' : 'OpenDesign · Stopped',
        statusLabel: isZh ? '已停止' : 'Stopped',
        cardTone: 'info',
        text: isZh ? '已停止当前任务，随时可以发新想法继续。' : 'Stopped the current task.',
        links: [{ label: isZh ? '查看任务' : 'View Task', url: `${publicOrigin.replace(/\/+$/, '')}/agent/${encodeURIComponent(result.chatId)}` }],
        contextMeta: baseMeta,
      };
    }

    const links = formatArtifactsLinks(result, publicOrigin, previewOrigin, isZh);
    const media = dryRun ? [] : await resolveMediaForReply(deps, owner, result.chatId, result.artifacts);
    const text = result.assistantText.trim() || (isZh ? '做好啦！可以点击下方链接查看作品。' : 'Done! Check the links below for your outputs.');
    const hasArtifacts = result.artifacts.length > 0;
    const hasDeployableProject = result.artifacts.some(
      (a) => (a.kind === 'game-project' || a.kind === 'design-project' || a.kind === 'motion-project') && Boolean(a.projectId),
    );
    return {
      chatId: event.chatId,
      threadId: event.threadId,
      replyToMessageId: event.messageId,
      title: hasArtifacts
        ? (isZh ? 'OpenDesign · 作品已就绪' : 'OpenDesign · Ready')
        : 'OpenDesign',
      statusLabel: hasArtifacts ? (isZh ? '已完成' : 'Ready') : (isZh ? '开源' : 'Open Source'),
      cardTone: hasArtifacts ? 'done' : 'info',
      subtitle: hasArtifacts
        ? (isZh
            ? `已完成 ${result.artifacts.length} 项作品`
            : `${result.artifacts.length} output${result.artifacts.length === 1 ? '' : 's'} ready`)
        : (isZh
            ? `${OPENDESIGN_BRAND.slogan} · ${OPENDESIGN_BRAND.taglineZh}`
            : `${OPENDESIGN_BRAND.slogan} · ${OPENDESIGN_BRAND.taglineEn}`),
      ...(hasDeployableProject ? {
        footer: isZh
          ? '回复 /deploy 可一键发布公开分享链接'
          : 'Reply /deploy to publish a live share link.',
      } : {}),
      text,
      links,
      brandPortals: buildOpenDesignStudioPortals(publicOrigin, isZh),
      ...(media.length > 0 ? { media } : {}),
      ...(hasDeployableProject ? { actions: [{ id: result.chatId, label: isZh ? '发布上线' : 'Publish Live', kind: 'deploy' }] } : {}),
      contextMeta: baseMeta,
    };
  }

  type ActiveTurnRecord = {
    controller: AbortController;
    workspaceId: string;
    ownerId: string;
    senderId: string;
  };
  const activeTurns = new Map<string, Set<ActiveTurnRecord>>();

  function registerActiveTurn(channelId: string, record: ActiveTurnRecord): () => void {
    let set = activeTurns.get(channelId);
    if (!set) {
      set = new Set();
      activeTurns.set(channelId, set);
    }
    set.add(record);
    return () => {
      set?.delete(record);
      if (set && set.size === 0) activeTurns.delete(channelId);
    };
  }

  function abortChannelTurns(
    channelId: string,
    filter?: { workspaceId?: string; principal?: string },
  ): number {
    let aborted = 0;
    const channelKeys = channelId === '*' ? [...activeTurns.keys()] : [channelId];
    for (const key of channelKeys) {
      const set = activeTurns.get(key);
      if (!set) continue;
      for (const rec of set) {
        if (filter?.workspaceId && rec.workspaceId !== filter.workspaceId) continue;
        if (filter?.principal && rec.ownerId !== filter.principal && rec.senderId !== filter.principal) continue;
        if (!rec.controller.signal.aborted) {
          rec.controller.abort(new Error('Channel access revoked'));
          aborted += 1;
        }
      }
    }
    return aborted;
  }

  async function handleInbound(
    channel: DecryptedChannel,
    event: InboundChannelEvent,
    options?: { dryRun?: boolean; adapter?: ChannelAdapter },
  ): Promise<ChannelSimulateResult> {
    const dryRun = Boolean(options?.dryRun);
    const adapter = options?.adapter ?? getChannelAdapter(channel.platform);
    const owner = ownerOf(channel);

    // 0. Drop bot self-echo events to prevent self-trigger loops.
    if (
      event.contextMeta?.isBot === true
      || event.contextMeta?.botMessage === true
      || (channel.botIdentity?.botId && event.senderId === channel.botIdentity.botId)
    ) {
      return { handled: false, ignoredReason: 'bot_echo', replies: [] };
    }

    // 1. Deduplicate retried platform events.
    if (!dryRun && event.eventId) {
      const claimed = await coordinator.claimEventDedup(channel.id, event.eventId, 300);
      if (!claimed) {
        return { handled: false, ignoredReason: 'duplicate_event', replies: [] };
      }
      void store.updateRuntimeState(channel.id, { lastEventAt: new Date().toISOString() }).catch(() => {});
    }

    // 1a. Phase-1 non-text attachment fast path (e.g. Feishu image/file): zero LLM/runner consumption.
    if (event.contextMeta?.nonTextAttachment === true) {
      const replies = await emitReplies(channel, event, [{
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        text: '云端一期暂不支持飞书图片或文件入站解析，请发送文字或链接。\nFeishu image and file attachments are not supported in Phase 1 yet. Please send text or a link instead.',
        contextMeta: event.contextMeta,
      }], dryRun, adapter);
      return { handled: true, replies };
    }

    const parsed = parseSlashCommand(event.text);
    const isJoinCommand = parsed?.command === 'join' || parsed?.command === 'claim';

    // 2. Enforce group @mention guard (slash commands bypass it so /help always works).
    if (event.chatType === 'group' && channel.config.groupRequireMention && !event.isMentioned && !parsed && !event.interactionAction) {
      return { handled: false, ignoredReason: 'mention_required', replies: [] };
    }

    // 3. Handle /join <code> BEFORE access control so invited collaborators can self-enroll.
    if (isJoinCommand) {
      const code = parsed!.args.trim().toUpperCase();
      if (!code) {
        const isZh = isChinesePrompt(event.text);
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: isZh ? '用法：/join <邀请码>' : 'Usage: /join <INVITE_CODE>',
          contextMeta: event.contextMeta,
        }], dryRun, adapter);
        return { handled: true, command: 'join', replies };
      }
      const pairing = await store.findPairingByCode(channel.id, code);
      const allowedKind = parsed!.command === 'claim'
        ? (pairing?.kind === 'pairing_request' || pairing?.kind === 'collaborator_invite')
        : pairing?.kind === 'collaborator_invite';
      if (!pairing || !allowedKind || pairing.status !== 'pending' || Date.parse(pairing.expiresAt) <= Date.now()) {
        const isExpired = Boolean(pairing && Date.parse(pairing.expiresAt) <= Date.now());
        if (pairing && pairing.status === 'pending' && isExpired) {
          await store.updatePairingStatus(channel.id, pairing.id, 'expired');
        }
        const isZh = isChinesePrompt(event.text);
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: isZh
            ? '该邀请码无效或已过期，请联系工作区管理员重新发送 /invite 获取新邀请码。'
            : 'That invite code is invalid or expired. Ask the workspace owner for a new /invite code.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter);
        return {
          handled: false,
          command: parsed!.command,
          ignoredReason: isExpired ? 'pairing_expired' : 'pairing_invalid',
          replies,
        };
      }
      if (dryRun) {
        return { handled: false, command: parsed!.command, ignoredReason: 'dry_run', replies: [] };
      }
      // Atomically claim the pairing BEFORE mutating allowedSenders to prevent dual-replica races.
      const claimed = store.claimPairing
        ? await store.claimPairing(channel.id, pairing.id, { platform: channel.platform, chatId: event.chatId })
        : await store.updatePairingStatus(channel.id, pairing.id, 'used');
      if (!claimed) {
        const isZh = isChinesePrompt(event.text);
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: isZh
            ? '该配对码已被他人认领或已失效。'
            : 'That pairing code has already been claimed or expired.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter);
        return { handled: false, command: parsed!.command, ignoredReason: 'pairing_already_claimed', replies };
      }
      const latestChannel = (await store.getByIdPublic(channel.id)) ?? channel;
      const nextAllowed = [...new Set([...latestChannel.config.allowedSenders, event.senderId])];
      const nextCollaborators = pairing.kind === 'collaborator_invite'
        ? [...new Set([...(latestChannel.config.collaboratorSenders ?? []), event.senderId])]
        : latestChannel.config.collaboratorSenders;
      await store.update(owner, channel.id, {
        config: {
          ...latestChannel.config,
          allowedSenders: nextAllowed,
          ...(nextCollaborators ? { collaboratorSenders: nextCollaborators } : {}),
        },
      });
      const isZh = isChinesePrompt(event.text);
      const replies = await emitReplies(channel, event, [{
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title: isZh ? 'OpenDesign · 已加入协作' : 'OpenDesign · Access Granted',
        statusLabel: isZh ? '已授权' : 'Ready',
        cardTone: 'done',
        text: isZh
          ? '欢迎加入 OpenDesign！现在可以直接在这里对话创作、查看进度或发布作品。输入 /help 查看全部产品与玩法。'
          : 'Welcome to OpenDesign! You can now create, check progress, and publish live links right here. Try /help to explore all studios.',
        footer: isZh ? '直接发一句话就能开始创作' : 'Send any prompt to start creating.',
        brandPortals: buildOpenDesignStudioPortals(publicOrigin, isZh),
        contextMeta: event.contextMeta,
      }], dryRun, adapter);
      return { handled: true, command: 'join', replies };
    }

    // 4. Access policy check (pairing / allowlist / open).
    if (!dryRun && channel.config.accessPolicy !== 'open') {
      const allowed = channel.config.allowedSenders.includes(event.senderId);
      if (!allowed) {
        if (channel.config.accessPolicy === 'allowlist') {
          await store.recordMessage({
            channelId: channel.id,
            externalEventId: event.eventId,
            direction: 'inbound',
            externalChatId: event.chatId,
            externalSenderId: event.senderId,
            summary: event.text.slice(0, 400),
            status: 'ignored',
            error: 'Sender not in allowlist',
          });
          const replies = await emitReplies(channel, event, [{
            chatId: event.chatId,
            threadId: event.threadId,
            replyToMessageId: event.messageId,
            text: 'You do not have access to this bot yet. Ask the owner to add your user ID or send you a /invite code.',
            contextMeta: event.contextMeta,
          }], dryRun, adapter);
          return { handled: false, ignoredReason: 'not_allowed', replies };
        }

        if (channel.config.accessPolicy === 'pairing') {
          // pairing mode
          let pairing = await store.findPendingPairingBySender(channel.id, event.senderId);
          if (!pairing || Date.parse(pairing.expiresAt) < Date.now()) {
            pairing = await store.createPairing({
              channelId: channel.id,
              kind: 'pairing_request',
              code: generatePairingCode(8),
              externalSenderId: event.senderId,
              externalSenderName: event.senderName ?? null,
              role: 'collaborator',
              expiresAt: new Date(Date.now() + PAIRING_TTL_MS).toISOString(),
            });
          }
          const isZh = isChinesePrompt(event.text);
          const replies = await emitReplies(channel, event, [{
            chatId: event.chatId,
            threadId: event.threadId,
            replyToMessageId: event.messageId,
            title: isZh ? '需要配对确认' : 'Pairing required',
            subtitle: isZh ? '首次连接安全校验' : 'One-time sender verification',
            statusLabel: isZh ? '待配对' : 'Pending',
            cardTone: 'approval',
            text: isZh
              ? `你的配对码（pairing code）：${pairing.code}\n\n请让工作区管理员在 Studio → Channels 中审批通过（24 小时内有效）。`
              : `Your pairing code is: ${pairing.code}\n\nAsk the owner to approve it in Studio → Channels (expires in 24 hours).`,
            footer: isZh ? '通过后即可直接在这里对话创作' : 'Once approved, send any message to start.',
            contextMeta: event.contextMeta,
          }], dryRun, adapter);
          return { handled: false, ignoredReason: 'pairing_required', replies };
        }
      }
    }

    if (!dryRun) {
      await store.recordMessage({
        channelId: channel.id,
        externalEventId: event.eventId,
        direction: 'inbound',
        externalChatId: event.chatId,
        externalSenderId: event.senderId,
        summary: event.text.slice(0, 400),
        status: 'received',
      });
    }

    // 5. Determine effective slash command or interaction action.
    const actionKind = event.interactionAction?.kind;
    const cmd = actionKind ?? parsed?.command;
    const cmdArgs = event.interactionAction?.targetId ?? parsed?.args ?? '';

    const existingSession = await store.getSession(channel.id, event.threadKey);

    // 5a. Unified Personal Agent routing for owner DMs (collaborators, groups,
    // open bots, /invite, and direct_session channels remain strictly isolated).
    const isCollaborator = (channel.config.collaboratorSenders ?? []).includes(event.senderId);
    const shouldRoutePersonalAgent = Boolean(deps.personalAgent)
      && channel.config.routingMode !== 'direct_session'
      && event.chatType === 'dm'
      && cmd !== 'invite'
      && !isCollaborator
      && (dryRun || channel.config.accessPolicy !== 'open');

    if (shouldRoutePersonalAgent && deps.personalAgent) {
      const seqKey = `${channel.id}:${event.chatId}`;
      const mySeq = (chatTurnSeq.get(seqKey) ?? 0) + 1;
      chatTurnSeq.set(seqKey, mySeq);

      const recordOutbound = async (
        msg: OutboundChannelMessage,
        status: 'accepted' | 'sent' | 'failed',
        error?: string,
        chatId?: string | null,
      ) => {
        await store.recordMessage({
          channelId: channel.id,
          direction: 'outbound',
          externalChatId: event.chatId,
          externalSenderId: event.senderId,
          superAgentChatId: chatId ?? null,
          summary: msg.text.slice(0, 400),
          status,
          ...(error ? { error } : {}),
        });
      };

      const upsertPersonalAgentSession = async (workerChatId?: string | null) => {
        const sanitized = sanitizeSessionContextMeta(event.contextMeta);
        await store.upsertSession({
          channelId: channel.id,
          externalThreadKey: event.threadKey,
          externalChatId: event.chatId,
          externalSenderId: event.senderId,
          externalSenderName: event.senderName ?? null,
          superAgentChatId: PERSONAL_AGENT_SESSION_ID,
          contextMeta: {
            ...(sanitized ?? {}),
            routingMode: 'personal_agent',
            ...(workerChatId ? { activeWorkerChatId: workerChatId } : {}),
          },
        }).catch(() => {});
      };

      const buildPersonalAgentOutbound = async (
        paRes: {
          title?: string;
          text: string;
          links: Array<{ label: string; url: string }>;
          artifacts?: ReadonlyArray<ChannelArtifactSummary>;
          actions: Array<{ id: string; chatId: string; targetId?: string; label: string; kind: string }>;
          activeWorkerChatId?: string | null;
          workerResult?: ChannelSuperAgentTurnResult;
        },
        assistantName = DEFAULT_PERSONAL_AGENT_NAME,
      ): Promise<OutboundChannelMessage> => {
        const originBase = publicOrigin.replace(/\/+$/, '');
        const previewBase = (previewOrigin || publicOrigin).replace(/\/+$/, '');
        const resolvedText = originBase
          ? paRes.text.replace(
              /(^|[\s("'`\[])(\/(?:(?:motion-api|cloud-api|api)\/[^\s)"'`\]]+|(?:design-preview|share)\/[^\s)"'`\]]+))/g,
              (_, prefix: string, rel: string) => {
                const base = rel.startsWith('/design-preview/') || rel.startsWith('/share/') ? previewBase : originBase;
                return `${prefix}${base}${rel}`;
              },
            )
          : paRes.text;
        const isZh = isChinesePrompt(event.text) || isChinesePrompt(resolvedText);
        const taskContext = paRes.workerResult?.state === 'waiting' || paRes.workerResult?.state === 'failed';
        const baseLinks: OutboundLinkItem[] = paRes.links
          .map((l) => {
            const url = absoluteUrl(l.url, publicOrigin, previewOrigin) ?? l.url;
            return {
              label: humanizeChannelLinkLabel(l.label, url, isZh, { taskContext }),
              url,
            };
          })
          .filter((l) => /^https?:\/\//i.test(l.url))
          .slice(0, 4);
        const actions = paRes.actions
          .filter((a): a is typeof a & { kind: 'approve' | 'reject' | 'deploy' } =>
            a.kind === 'approve' || a.kind === 'reject' || a.kind === 'deploy')
          .map((a) => ({
            id: a.targetId || a.chatId,
            label: a.label,
            kind: a.kind,
          }))
          .slice(0, 3);
        const mergedArtifacts: ChannelArtifactSummary[] = [
          ...(paRes.workerResult?.artifacts ?? []),
          ...(paRes.artifacts ?? []),
        ];
        const targetChatId = paRes.workerResult?.chatId ?? paRes.activeWorkerChatId ?? '';
        const media = !dryRun && mergedArtifacts.length > 0 && targetChatId
          ? await resolveMediaForReply(deps, owner, targetChatId, mergedArtifacts)
          : [];
        const isIntroOrHelp = isGreetingOrCapabilityPrompt(event.text) || cmd === 'help';
        const isIntroOrDeliverable = isIntroOrHelp || mergedArtifacts.length > 0 || baseLinks.length > 0;
        const isRichCardPlatform = channel.platform === 'feishu'
          || channel.platform === 'discord'
          || channel.platform === 'slack'
          || channel.platform === 'slack';
        const shouldBrandCard = isRichCardPlatform || isIntroOrDeliverable || Boolean(paRes.title);
        const links = taskContext
          ? baseLinks.slice(0, 2)
          : (isRichCardPlatform && (isIntroOrHelp || baseLinks.length === 0)) || isIntroOrHelp
            ? buildOpenDesignCtaLinks(publicOrigin, isZh, baseLinks, { includeCloud: true, maxButtons: 3 })
            : baseLinks;
        const rawTitle = paRes.title?.trim();
        const brandedTitle = rawTitle
          ? (rawTitle.toLowerCase().includes('opendesign') ? rawTitle : `${OPENDESIGN_BRAND.name} · ${rawTitle}`)
          : (shouldBrandCard ? `${OPENDESIGN_BRAND.name} · ${assistantName}` : undefined);
        const subtitle = isIntroOrHelp
          ? (isZh
              ? `${OPENDESIGN_BRAND.slogan} · ${OPENDESIGN_BRAND.taglineZh}`
              : `${OPENDESIGN_BRAND.slogan} · ${OPENDESIGN_BRAND.taglineEn}`)
          : undefined;
        const portals = taskContext
          ? undefined
          : isIntroOrHelp || mergedArtifacts.length > 0
            ? buildOpenDesignStudioPortals(publicOrigin, isZh)
            : isRichCardPlatform
              ? buildOpenDesignMinimalPortals(isZh)
              : undefined;
        return {
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          ...(brandedTitle ? { title: brandedTitle } : {}),
          ...(subtitle ? { subtitle } : {}),
          ...(shouldBrandCard ? {
            cardTone: taskContext
              ? (paRes.workerResult?.state === 'failed' ? 'error' : 'approval')
              : mergedArtifacts.length > 0
                ? 'done'
                : 'info',
            statusLabel: paRes.workerResult?.state === 'failed'
              ? (isZh ? '需处理' : 'Attention')
              : paRes.workerResult?.state === 'waiting'
                ? (isZh ? '待确认' : 'Confirm')
                : mergedArtifacts.length > 0
                  ? (isZh ? '已完成' : 'Ready')
                  : (isZh ? '开源' : 'Open Source'),
          } : {}),
          text: resolvedText,
          links,
          ...(portals ? { brandPortals: portals } : {}),
          ...(media.length > 0 ? { media } : {}),
          ...(actions.length > 0 ? { actions } : {}),
          contextMeta: event.contextMeta,
        };
      };

      if (dryRun) {
        const dryAssistantName = (await deps.personalAgent.getAssistantName?.(owner).catch(() => undefined)) || DEFAULT_PERSONAL_AGENT_NAME;
        const paRes = await deps.personalAgent.handleChannelTurn(owner, {
          channelId: channel.id,
          channelName: channel.name,
          platform: channel.platform,
          senderId: event.senderId,
          senderName: event.senderName,
          text: event.text,
          command: cmd,
          commandArgs: cmdArgs,
          paidGenerationPolicy: channel.config.paidGenerationPolicy,
          allowWebDeploy: channel.config.allowWebDeploy,
          requireDeployApproval: channel.config.requireDeployApproval,
          defaultModel: channel.config.defaultModel,
          dryRun: true,
          waitForResult: true,
        });
        const outbound = await buildPersonalAgentOutbound(paRes, dryAssistantName);
        const replies = await emitReplies(
          channel,
          event,
          [outbound],
          true,
          adapter,
          paRes.activeWorkerChatId ?? undefined,
        );
        return {
          handled: true,
          command: paRes.command ?? cmd,
          superAgentChatId: paRes.activeWorkerChatId ?? undefined,
          replies,
        };
      }

      let trackedChatId: string | null = null;
      const assistantName = (await deps.personalAgent.getAssistantName?.(owner).catch(() => undefined)) || DEFAULT_PERSONAL_AGENT_NAME;
      const interaction = createChannelInteraction({
        channel,
        event,
        adapter,
        fetchImpl,
        dryRun: false,
        assistantName,
        onOutboundRecorded: (msg, status, error) => recordOutbound(msg, status, error, trackedChatId),
      });
      await interaction.start();

      const turnAbort = new AbortController();
      const unregisterTurn = registerActiveTurn(channel.id, {
        controller: turnAbort,
        workspaceId: channel.workspaceId,
        ownerId: channel.ownerId,
        senderId: event.senderId,
      });

      try {
        const uploadedAttachments = await uploadInboundAttachments(owner, event);
        const paRes = await deps.personalAgent.handleChannelTurn(owner, {
          channelId: channel.id,
          channelName: channel.name,
          platform: channel.platform,
          senderId: event.senderId,
          senderName: event.senderName,
          text: event.text,
          command: cmd,
          commandArgs: cmdArgs,
          paidGenerationPolicy: channel.config.paidGenerationPolicy,
          allowWebDeploy: channel.config.allowWebDeploy,
          requireDeployApproval: channel.config.requireDeployApproval,
          defaultModel: channel.config.defaultModel,
          ...(uploadedAttachments.length > 0 ? { attachments: uploadedAttachments } : {}),
          waitForResult: false,
          signal: turnAbort.signal,
          onProgress: (ev) => interaction.reportProgress(ev.step, ev.note),
          onAsyncResult: async (asyncRes) => {
            trackedChatId = asyncRes.activeWorkerChatId ?? trackedChatId;
            await upsertPersonalAgentSession(trackedChatId);
            const outbound = await buildPersonalAgentOutbound(asyncRes, assistantName);
            const superseded = (chatTurnSeq.get(seqKey) ?? mySeq) > mySeq;
            const tone = asyncRes.workerResult?.state === 'failed'
              ? 'error'
              : asyncRes.workerResult?.state === 'waiting'
                ? 'approval'
                : 'done';
            await interaction.finish(outbound, { tone, superseded });
          },
        });
        trackedChatId = paRes.activeWorkerChatId ?? trackedChatId;
        await upsertPersonalAgentSession(trackedChatId);
        const outbound = await buildPersonalAgentOutbound(paRes, assistantName);
        if (paRes.dispatchedBackground) {
          await interaction.handOffBackground(outbound);
        } else {
          await interaction.finish(outbound, { tone: 'done' });
        }
        return {
          handled: true,
          command: paRes.command ?? cmd,
          superAgentChatId: paRes.activeWorkerChatId ?? undefined,
          replies: [{
            ...(outbound.title ? { title: outbound.title } : {}),
            text: outbound.text,
            ...(outbound.links && outbound.links.length > 0 ? { links: outbound.links } : {}),
            ...(outbound.media && outbound.media.length > 0 ? { mediaCount: outbound.media.length } : {}),
            ...(outbound.actions && outbound.actions.length > 0 ? { actions: outbound.actions } : {}),
          }],
        };
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : 'Something went wrong while handling your message.';
        logger?.warn('Personal Agent channel turn failed', { channelId: channel.id, error: errMsg });
        await interaction.fail(errMsg);
        return {
          handled: true,
          replies: [{ text: errMsg }],
        };
      } finally {
        unregisterTurn();
      }
    }

    if (cmd === 'help') {
      const isZh = isChinesePrompt(event.text);
      const origin = publicOrigin.replace(/\/+$/, '');
      const lines = isZh
        ? [
            `**${OPENDESIGN_BRAND.name}** · ${OPENDESIGN_BRAND.slogan} — ${OPENDESIGN_BRAND.ossPositioningZh}`,
            '直接发一句话，就能调用全栈创作套件完成：',
            '• **Design Studio**：交互原型、网页、海报、品牌设计与演示文稿',
            '• **Motion Studio & Audio**：AI 视频、可编辑动效、配音与配乐',
            '• **Game Studio / OpenGame**：可玩 2D/3D 游戏与试玩发布',
            '• **Web / Desktop / MCP / 多渠道**：支持本地 Agent、多平台机器人、一键发布与协作',
            '',
            '**常用指令**',
            ...CHANNEL_SLASH_COMMANDS.map((c) => `• \`${c.usage}\` — ${c.description}`),
          ]
        : [
            `**${OPENDESIGN_BRAND.name}** · ${OPENDESIGN_BRAND.slogan} — ${OPENDESIGN_BRAND.ossPositioningEn}`,
            'Send any message to create and ship across the full-stack creative suite:',
            '• **Design Studio** — UI prototypes, websites, posters, brands, and decks',
            '• **Motion Studio & Audio** — AI videos, editable motion graphics, voice, and music',
            '• **Game Studio / OpenGame** — playable 2D/3D games',
            '• **Web / Desktop / MCP / Channels** — local agents, multi-channel bots, live share links, and team invites',
            '',
            '**Commands**',
            ...CHANNEL_SLASH_COMMANDS.map((c) => `• \`${c.usage}\` — ${c.description}`),
          ];
      const replies = await emitReplies(channel, event, [{
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title: isZh ? 'OpenDesign · 使用指南' : 'OpenDesign · Creative Guide',
        subtitle: isZh ? `${channel.platform} 机器人协作入口` : `${channel.platform} bot gateway`,
        statusLabel: isZh ? '指南' : 'Guide',
        cardTone: 'info',
        text: lines.join('\n'),
        footer: isZh ? '试试发：帮我做一张春季咖啡海报' : 'Try: "Design a minimalist coffee launch poster"',
        links: [
          { label: isZh ? '查看 OpenDesign 任务' : 'View OpenDesign Tasks', url: `${origin}/agent` },
          { label: isZh ? '云端工作台' : 'OpenDesign Cloud', url: OPENDESIGN_BRAND.cloudAppUrl },
          { label: isZh ? 'GitHub 开源' : 'GitHub', url: OPENDESIGN_BRAND.githubOpenDesignUrl },
        ],
        brandPortals: buildOpenDesignStudioPortals(publicOrigin, isZh),
        contextMeta: event.contextMeta,
      }], dryRun, adapter);
      return { handled: true, command: 'help', replies };
    }

    if (cmd === 'status') {
      const isZh = isChinesePrompt(event.text);
      if (!existingSession) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          title: isZh ? 'OpenDesign · 任务状态' : 'OpenDesign · Task Status',
          statusLabel: isZh ? '空闲' : 'Idle',
          cardTone: 'info',
          text: isZh ? '当前对话还没有进行中的任务，直接发一句话就能开始！' : 'No active OpenDesign task in this thread yet. Send a prompt to start!',
          brandPortals: buildOpenDesignMinimalPortals(isZh),
          contextMeta: event.contextMeta,
        }], dryRun, adapter);
        return { handled: true, command: 'status', replies };
      }
      const chat = await runner.getChat(owner, existingSession.superAgentChatId);
      const text = chat
        ? (isZh
            ? `• **状态**：${chat.state}\n• **已完成作品**：${chat.artifacts.length} 项\n• **待确认事项**：${chat.approvals.length} 项`
            : `• **Status**: ${chat.state}\n• **Outputs**: ${chat.artifacts.length}\n• **Pending confirmations**: ${chat.approvals.length}`)
        : (isZh
            ? '上一个任务已结束或不可用，直接发消息或输入 /new 重新开始。'
            : 'Previous task is no longer available. Send a message or /new to start fresh.');
      const replies = await emitReplies(channel, event, [{
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title: isZh ? 'OpenDesign · 任务状态' : 'OpenDesign · Task Status',
        statusLabel: chat?.state === 'waiting' ? (isZh ? '待确认' : 'Confirm') : (chat?.state === 'running' ? (isZh ? '处理中' : 'Working') : (isZh ? '在线' : 'Active')),
        cardTone: chat?.state === 'waiting' ? 'approval' : chat?.state === 'failed' ? 'error' : 'info',
        text,
        links: chat
          ? formatArtifactsLinks(chat, publicOrigin, previewOrigin, isZh)
          : undefined,
        brandPortals: buildOpenDesignMinimalPortals(isZh),
        contextMeta: event.contextMeta,
      }], dryRun, adapter, existingSession.superAgentChatId);
      return { handled: true, command: 'status', superAgentChatId: existingSession.superAgentChatId, replies };
    }

    if (cmd === 'stop') {
      const isZh = isChinesePrompt(event.text);
      if (dryRun) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: isZh
            ? `[Dry Run] 将停止当前对话任务（未执行实际操作）。`
            : `[Dry Run] Would stop the current task (no side effects executed).`,
          contextMeta: event.contextMeta,
        }], true, adapter, existingSession?.superAgentChatId);
        return { handled: true, command: 'stop', superAgentChatId: existingSession?.superAgentChatId, replies };
      }
      if (existingSession) {
        await runner.stopTurn(owner, existingSession.superAgentChatId).catch(() => {});
      }
      const replies = await emitReplies(channel, event, [{
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        text: existingSession
          ? (isZh ? '已停止当前 OpenDesign 任务。' : 'Stopped the current OpenDesign task.')
          : (isZh ? '当前没有正在运行的任务。' : 'No active task to stop.'),
        contextMeta: event.contextMeta,
      }], dryRun, adapter, existingSession?.superAgentChatId);
      return { handled: true, command: 'stop', superAgentChatId: existingSession?.superAgentChatId, replies };
    }

    if (cmd === 'approve' || cmd === 'reject') {
      const isZh = isChinesePrompt(event.text);
      if (deps.authorizeActor) {
        const authz = await deps.authorizeActor(owner, event, 'write');
        if (!authz.allowed) {
          const replies = await emitReplies(channel, event, [{
            chatId: event.chatId,
            threadId: event.threadId,
            replyToMessageId: event.messageId,
            text: isZh ? '无权执行审批操作。' : 'You do not have permission to approve or reject this action.',
            contextMeta: event.contextMeta,
          }], dryRun, adapter, existingSession?.superAgentChatId);
          return { handled: false, command: cmd, ignoredReason: 'forbidden', replies };
        }
      }
      if (dryRun) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: isZh
            ? `[Dry Run] 将对当前待确认事项执行 ${cmd}（未执行实际操作）。`
            : `[Dry Run] Would execute /${cmd} on pending approval (no side effects executed).`,
          contextMeta: event.contextMeta,
        }], true, adapter, existingSession?.superAgentChatId);
        return { handled: true, command: cmd, superAgentChatId: existingSession?.superAgentChatId, replies };
      }
      if (!existingSession) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: isZh ? '当前对话没有待确认的事项。' : 'No pending approval in this thread.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter);
        return { handled: true, command: cmd, replies };
      }
      const current = await runner.getChat(owner, existingSession.superAgentChatId);
      const targetApproval = cmdArgs
        ? current?.approvals.find((a) => a.id === cmdArgs) ?? current?.approvals[0]
        : current?.approvals[0];
      if (!targetApproval) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: isZh ? '当前没有待确认的事项。' : 'There are no pending approvals right now.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter, existingSession.superAgentChatId);
        return { handled: true, command: cmd, superAgentChatId: existingSession.superAgentChatId, replies };
      }
      // Idempotency guard so rapid repeated approval clicks execute strictly once.
      const approvalClaimed = await coordinator.claimEventDedup(channel.id, `approval:${targetApproval.id}`, 300);
      if (!approvalClaimed) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: isZh ? '该审批已处理，无需重复点击。' : 'This approval has already been processed.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter, existingSession.superAgentChatId);
        return { handled: true, command: cmd, superAgentChatId: existingSession.superAgentChatId, replies };
      }
      const updated = await runner.answerApproval(owner, existingSession.superAgentChatId, targetApproval.id, cmd === 'approve');
      const msg = await formatTurnResult(owner, event, updated, dryRun);
      const replies = await emitReplies(channel, event, [msg], dryRun, adapter, updated.chatId);
      return { handled: true, command: cmd, superAgentChatId: updated.chatId, replies };
    }

    if (cmd === 'invite') {
      const isZh = isChinesePrompt(event.text);
      if (isCollaborator) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: isZh ? '仅工作区所有者或编辑者可创建邀请码。' : 'Only workspace owners or editors can create invite codes.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter, existingSession?.superAgentChatId);
        return { handled: false, command: 'invite', ignoredReason: 'forbidden', replies };
      }
      if (deps.authorizeActor) {
        const authz = await deps.authorizeActor(owner, event, 'invite');
        if (!authz.allowed) {
          const replies = await emitReplies(channel, event, [{
            chatId: event.chatId,
            threadId: event.threadId,
            replyToMessageId: event.messageId,
            text: isZh ? '无权创建工作区协作邀请码。' : 'You do not have permission to invite collaborators.',
            contextMeta: event.contextMeta,
          }], dryRun, adapter, existingSession?.superAgentChatId);
          return { handled: false, command: 'invite', ignoredReason: 'forbidden', replies };
        }
      }
      if (dryRun) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          title: isZh ? 'OpenDesign · 邀请协作者' : 'OpenDesign · Invite Collaborator',
          statusLabel: 'Dry Run',
          cardTone: 'info',
          text: isZh
            ? `[Dry Run] 将生成 24 小时有效的单次协作邀请码（未写入数据库）。`
            : `[Dry Run] Would generate a single-use 24h collaborator invite code (no record created).`,
          contextMeta: event.contextMeta,
        }], true, adapter, existingSession?.superAgentChatId);
        return { handled: true, command: 'invite', superAgentChatId: existingSession?.superAgentChatId, replies };
      }
      const code = generatePairingCode(8);
      await store.createPairing({
        channelId: channel.id,
        kind: 'collaborator_invite',
        code,
        externalSenderName: cmdArgs ? cmdArgs.slice(0, 80) : null,
        role: 'collaborator',
        expiresAt: new Date(Date.now() + PAIRING_TTL_MS).toISOString(),
      });
      const wsInfo: { consoleUrl?: string; workspaceName?: string; workspaceSlug?: string; role?: string } = collaboration
        ? await collaboration.getWorkspaceInviteInfo(owner).catch(() => ({}))
        : {};
      const lines = isZh
        ? [
            `协作邀请码：${code}`,
            `请让伙伴向机器人发送：/join ${code}`,
            '24 小时内有效，单次使用。',
          ]
        : [
            `Bot collaborator invite code: ${code}`,
            `Ask your collaborator to send: /join ${code}`,
            'Valid for 24 hours (single use).',
          ];
      if (wsInfo.workspaceName) {
        lines.push('', isZh ? `工作区：${wsInfo.workspaceName}` : `Workspace: ${wsInfo.workspaceName}`);
      }
      const links: OutboundLinkItem[] = [];
      if (wsInfo.consoleUrl && /^https?:\/\//i.test(wsInfo.consoleUrl)) {
        links.push({ label: isZh ? '管理团队成员' : 'Manage Team Members', url: wsInfo.consoleUrl });
      }
      if (existingSession) {
        const origin = publicOrigin.replace(/\/+$/, '');
        const isPersonal = existingSession.superAgentChatId === PERSONAL_AGENT_SESSION_ID;
        links.push({
          label: isPersonal
            ? (isZh ? '管理渠道' : 'OpenDesign Channels')
            : (isZh ? '查看 OpenDesign 任务' : 'View OpenDesign Tasks'),
          url: isPersonal
            ? `${origin}/channels`
            : `${origin}/agent/${encodeURIComponent(existingSession.superAgentChatId)}`,
        });
      }
      const replies = await emitReplies(channel, event, [{
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title: isZh ? 'OpenDesign · 邀请协作者' : 'OpenDesign · Invite Collaborator',
        subtitle: wsInfo.workspaceName || undefined,
        statusLabel: isZh ? '24h 有效' : 'Invite',
        cardTone: 'info',
        text: lines.join('\n'),
        footer: isZh ? '协作者加入后可独立使用自己的对话空间' : 'Collaborators get their own private thread.',
        links,
        brandPortals: buildOpenDesignMinimalPortals(isZh),
        contextMeta: event.contextMeta,
      }], dryRun, adapter, existingSession?.superAgentChatId);
      return { handled: true, command: 'invite', superAgentChatId: existingSession?.superAgentChatId, replies };
    }

    if (cmd === 'deploy') {
      const isZhDeploy = isChinesePrompt(event.text);
      if (!channel.config.allowWebDeploy) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: isZhDeploy
            ? '当前渠道尚未开启网页发布权限，可在 Channels 中打开。'
            : 'Web deployment from this channel is disabled in Channels.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter);
        return { handled: true, command: 'deploy', replies };
      }
      if (!deploy) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: isZhDeploy
            ? '当前服务尚未配置网页发布功能。'
            : 'Web deployment is not configured on this server.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter);
        return { handled: true, command: 'deploy', replies };
      }

      const tokens = cmdArgs.split(/\s+/).filter(Boolean);
      const subAction = tokens[0] === 'status' || tokens[0] === 'stop' ? tokens.shift()! : 'publish';
      const deployAction: ChannelActorAction = subAction === 'status' ? 'deploy_read' : 'deploy_write';
      if (isCollaborator && subAction !== 'status') {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: isZhDeploy
            ? '仅渠道所有者可执行发布或停止发布操作。'
            : 'Only the channel owner can publish or stop deployments.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter, existingSession?.superAgentChatId);
        return { handled: false, command: 'deploy', ignoredReason: 'forbidden', replies };
      }
      if (deps.authorizeActor) {
        const authz = await deps.authorizeActor(owner, event, deployAction);
        if (!authz.allowed) {
          const replies = await emitReplies(channel, event, [{
            chatId: event.chatId,
            threadId: event.threadId,
            replyToMessageId: event.messageId,
            text: isZhDeploy
              ? '无权执行该部署操作，需要工作区编辑者及以上权限。'
              : 'You do not have permission for this deploy action (editor role required for publish/stop).',
            contextMeta: event.contextMeta,
          }], dryRun, adapter, existingSession?.superAgentChatId);
          return { handled: false, command: 'deploy', ignoredReason: 'forbidden', replies };
        }
      }
      const explicitKind = tokens[0] === 'game' || tokens[0] === 'design' || tokens[0] === 'motion'
        ? (tokens.shift() as ChannelDeployTargetKind)
        : undefined;
      const explicitProjectId = tokens[0] && tokens[0] !== existingSession?.superAgentChatId ? tokens[0] : undefined;

      const chat = existingSession ? await runner.getChat(owner, existingSession.superAgentChatId) : null;
      const target = resolveProjectTargetFromArtifacts(chat?.artifacts ?? [], explicitKind, explicitProjectId);
      if (!target) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: isZhDeploy
            ? '当前对话里还没有可发布的游戏、网页或视频项目。先让 OpenDesign 创建一个，或发送 `/deploy game <projectId>`。'
            : 'No game, website, or video project was found in this thread yet. Ask OpenDesign to create one first, or pass `/deploy game <projectId>`.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter, existingSession?.superAgentChatId);
        return { handled: true, command: 'deploy', replies };
      }

      if (dryRun && subAction !== 'status') {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          title: isZhDeploy ? 'OpenDesign · 发布预览' : 'OpenDesign · Deploy Preview',
          subtitle: `${target.targetKind} · ${target.projectId}`,
          statusLabel: 'Dry Run',
          cardTone: 'info',
          text: isZhDeploy
            ? `[Dry Run] 将对 ${target.targetKind} 项目 ${target.projectId} 执行 ${subAction}（未执行实际发布）。`
            : `[Dry Run] Would run /deploy ${subAction} for ${target.targetKind} project ${target.projectId} (no side effects executed).`,
          contextMeta: event.contextMeta,
        }], true, adapter, existingSession?.superAgentChatId);
        return { handled: true, command: 'deploy', superAgentChatId: existingSession?.superAgentChatId, replies };
      }

      // Idempotency guard so rapid repeated interactive deploy button clicks execute strictly once.
      if (event.interactionAction?.kind === 'deploy' && subAction !== 'status') {
        const deployDedupKey = `deploy:${subAction}:${target.targetKind}:${target.projectId}`;
        const deployClaimed = await coordinator.claimEventDedup(channel.id, deployDedupKey, 300);
        if (!deployClaimed) {
          const replies = await emitReplies(channel, event, [{
            chatId: event.chatId,
            threadId: event.threadId,
            replyToMessageId: event.messageId,
            text: isZhDeploy ? '该部署操作已提交，无需重复点击。' : 'This deploy action has already been submitted.',
            contextMeta: event.contextMeta,
          }], dryRun, adapter, existingSession?.superAgentChatId);
          return { handled: true, command: 'deploy', superAgentChatId: existingSession?.superAgentChatId, replies };
        }
      }

      const deployRes = subAction === 'status'
        ? await deploy.getPublicationStatus(owner, target)
        : subAction === 'stop'
          ? await deploy.stopPublication(owner, {
              ...target,
              requireApproval: channel.config.requireDeployApproval,
              channelPlatform: channel.platform,
            })
          : await deploy.publishProject(owner, {
              ...target,
              requireApproval: channel.config.requireDeployApproval,
              channelPlatform: channel.platform,
            });

      const isZh = isChinesePrompt(event.text);
      const isStopAction = subAction === 'stop';
      const links: OutboundLinkItem[] = [];
      if (deployRes.url) links.push({ label: isZh ? '打开在线链接' : 'Open Live Link', url: deployRes.url });
      if (deployRes.approvalUrl) {
        links.push({
          label: isStopAction
            ? (isZh ? '在浏览器确认停止发布' : 'Confirm Unpublish in Browser')
            : (isZh ? '在浏览器确认发布' : 'Confirm Publish in Browser'),
          url: deployRes.approvalUrl,
        });
      }

      const title = deployRes.status === 'published'
        ? (isZh ? '已发布上线' : 'Deployed live')
        : deployRes.status === 'approval_required'
          ? (isStopAction
              ? (isZh ? '等待下线确认' : 'Unpublish approval required')
              : (isZh ? '等待发布确认' : 'Publish approval required'))
          : deployRes.status === 'stopped'
            ? (isZh ? '已停止发布' : 'Deployment stopped')
            : (isZh ? '发布状态' : 'Deployment status');
      const statusLabel = deployRes.status === 'published'
        ? (isZh ? '已上线' : 'Live')
        : deployRes.status === 'approval_required'
          ? (isZh ? '待确认' : 'Confirm')
          : deployRes.status === 'stopped'
            ? (isZh ? '已下线' : 'Stopped')
            : (isZh ? '状态' : 'Status');
      const text = deployRes.status === 'published'
        ? (isZh
            ? `你的 ${target.targetKind} 项目已上线！${deployRes.url ? `\n${deployRes.url}` : ''}`
            : `Your ${target.targetKind} project is live!${deployRes.url ? `\n${deployRes.url}` : ''}`)
        : deployRes.status === 'approval_required'
          ? (isStopAction
              ? (isZh
                  ? `请打开确认链接，停止这个 ${target.targetKind} 项目的公开发布。`
                  : `Open the confirmation link to unpublish this ${target.targetKind} project.`)
              : (isZh
                  ? `请打开确认链接，将这个 ${target.targetKind} 项目发布为公开访问。`
                  : `Open the confirmation link to publish this ${target.targetKind} project publicly.`))
          : deployRes.message || `Status: ${deployRes.status}`;
      const footer = deployRes.status === 'published'
        ? (isZh ? '可以直接分享给伙伴体验' : 'Ready to share with teammates and friends.')
        : deployRes.status === 'approval_required'
          ? (isStopAction
              ? (isZh ? '确认前当前链接仍保持可访问' : 'The live link stays active until you confirm.')
              : (isZh ? '确认前不会对外公开' : 'Nothing is public until you confirm.'))
          : undefined;

      const cardTone: OutboundChannelMessage['cardTone'] = deployRes.status === 'published'
        ? 'done'
        : deployRes.status === 'approval_required'
          ? 'approval'
          : deployRes.status === 'stopped'
            ? 'info'
            : 'error';
      const replies = await emitReplies(channel, event, [{
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title,
        subtitle: `${target.targetKind} · ${target.projectId}`,
        statusLabel,
        text,
        ...(footer ? { footer } : {}),
        links,
        ...(deployRes.status === 'published' ? { brandPortals: buildOpenDesignStudioPortals(publicOrigin, isZh) } : {}),
        cardTone,
        forceCard: true,
        contextMeta: event.contextMeta,
      }], dryRun, adapter, existingSession?.superAgentChatId);
      return { handled: true, command: 'deploy', superAgentChatId: existingSession?.superAgentChatId, replies };
    }

    // 6. /new rotates the thread's Super Agent session (and optionally runs the prompt immediately).
    let activeChatId = existingSession?.superAgentChatId === PERSONAL_AGENT_SESSION_ID
      ? undefined
      : existingSession?.superAgentChatId;
    let promptText = event.text.trim();
    if (cmd === 'new') {
      if (!dryRun) {
        await store.deleteSession(channel.id, event.threadKey);
      }
      activeChatId = undefined;
      promptText = cmdArgs.trim();
      if (!promptText) {
        const isZh = isChinesePrompt(event.text);
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: isZh
            ? '已开启一个新的 OpenDesign 任务，直接发送你的需求吧！'
            : 'Started a fresh OpenDesign task. Send your next prompt!',
          contextMeta: event.contextMeta,
        }], dryRun, adapter);
        return { handled: true, command: 'new', replies };
      }
    }

    // 7. Normal turn execution through Super Agent.
    if (deps.authorizeActor && !dryRun) {
      const authz = await deps.authorizeActor(owner, event, 'write');
      if (!authz.allowed) {
        const isZhAuthz = isChinesePrompt(promptText);
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: isZhAuthz
            ? '当前工作区未绑定或你没有写入权限，无法执行该操作。'
            : 'Workspace is unbound or you lack write permission to run this action.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter, activeChatId);
        return { handled: false, ignoredReason: 'forbidden', replies };
      }
    }
    if (dryRun) {
      const isZh = isChinesePrompt(promptText);
      const replies = await emitReplies(channel, event, [{
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title: `${OPENDESIGN_BRAND.name} · Dry Run`,
        subtitle: `${channel.name} · ${channel.platform}`,
        statusLabel: isZh ? '预览' : 'Preview',
        cardTone: 'info',
        text: isZh
          ? `[Dry Run] 模拟路由到 ${channel.name} (${channel.platform})，发送者：${event.senderId}。未执行真实任务或写入状态。\n\n消息：${promptText.slice(0, 300)}`
          : `[Dry Run] Previewed direct route on ${channel.name} (${channel.platform}) for sender ${event.senderId}. No real turn or state mutation was executed.\n\nPrompt: ${promptText.slice(0, 300)}`,
        contextMeta: event.contextMeta,
      }], true, adapter, activeChatId);
      return {
        handled: true,
        superAgentChatId: activeChatId,
        replies,
      };
    }

    let directTrackedChatId: string | null = activeChatId ?? null;
    const directInteraction = dryRun
      ? null
      : createChannelInteraction({
          channel,
          event,
          adapter,
          fetchImpl,
          dryRun: false,
          assistantName: DEFAULT_PERSONAL_AGENT_NAME,
          onOutboundRecorded: async (msg, status, error) => {
            await store.recordMessage({
              channelId: channel.id,
              direction: 'outbound',
              externalChatId: event.chatId,
              externalSenderId: event.senderId,
              superAgentChatId: directTrackedChatId,
              summary: msg.text.slice(0, 400),
              status,
              ...(error ? { error } : {}),
            });
          },
        });
    if (directInteraction) {
      await directInteraction.start();
    }

    const directAbort = new AbortController();
    const unregisterDirect = registerActiveTurn(channel.id, {
      controller: directAbort,
      workspaceId: channel.workspaceId,
      ownerId: channel.ownerId,
      senderId: event.senderId,
    });

    const uploadedAttachments = await uploadInboundAttachments(owner, event, activeChatId);

    try {
      const result = await runner.runTurn(owner, {
        channelId: channel.id,
        chatId: activeChatId,
        title: `[${channel.name}] ${promptText.slice(0, 48)}`,
        text: promptText,
        hiddenInstructions: buildHiddenInstructions(channel),
        requestId: `ch-${channel.id.slice(0, 8)}-${event.eventId ? event.eventId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) : randomUUID().slice(0, 16)}`,
        model: channel.config.defaultModel,
        paidGenerationPolicy: channel.config.paidGenerationPolicy,
        ...(uploadedAttachments.length > 0 ? { attachments: uploadedAttachments } : {}),
        ...(directInteraction ? { onProgress: (label: string) => directInteraction.reportProgress(label) } : {}),
        signal: directAbort.signal,
      });
      directTrackedChatId = result.chatId;

      await store.upsertSession({
        channelId: channel.id,
        externalThreadKey: event.threadKey,
        externalChatId: event.chatId,
        externalSenderId: event.senderId,
        externalSenderName: event.senderName ?? null,
        superAgentChatId: result.chatId,
        contextMeta: sanitizeSessionContextMeta(event.contextMeta),
      });

      const outbound = await formatTurnResult(owner, event, result, dryRun);
      if (directInteraction) {
        const tone = result.state === 'failed'
          ? 'error'
          : result.state === 'waiting'
            ? 'approval'
            : 'done';
        await directInteraction.finish(outbound, { tone });
        return {
          handled: true,
          superAgentChatId: result.chatId,
          replies: [{
            ...(outbound.title ? { title: outbound.title } : {}),
            text: outbound.text,
            ...(outbound.links && outbound.links.length > 0 ? { links: outbound.links } : {}),
            ...(outbound.media && outbound.media.length > 0 ? { mediaCount: outbound.media.length } : {}),
            ...(outbound.actions && outbound.actions.length > 0 ? { actions: outbound.actions } : {}),
          }],
        };
      }
      const replies = await emitReplies(channel, event, [outbound], dryRun, adapter, result.chatId);
      return {
        handled: true,
        superAgentChatId: result.chatId,
        replies,
      };
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : 'Super Agent could not finish this request.';
      if (directInteraction) {
        await directInteraction.fail(errMsg);
        return { handled: true, replies: [{ text: errMsg }] };
      }
      throw error;
    } finally {
      unregisterDirect();
    }
  }

  return {
    handleInbound,
    abortChannelTurns,
  };
}

export type ChannelRouter = ReturnType<typeof createChannelRouter>;
