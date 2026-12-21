/**
 * Local / desktop Personal Agent host (`server.ts` adapter).
 *
 * Wraps the existing local `superAgentConversations(store)`,
 * `conversationDigest(chat)`, and `webPublishFor(...)` services so the
 * Personal Agent reads and coordinates real local `SuperAgentChat` sessions.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  isPersonalAgentMemoryScope,
  type ManagedSessionDetail,
  type ManagedSessionProjectKind,
  type ManagedSessionSummary,
  type PersonalAgentBriefFeedback,
  type PersonalAgentScheduleCadence,
  type PersonalAgentScheduleKind,
  type PersonalAgentScheduleStatus,
  type PersonalAgentSessionAction,
} from '../shared/personal-agent.ts';
import type { SuperAgentChat, SuperAgentResourceAttachment } from '../shared/super-agent.ts';
import { humanizeWorkerStep, isChinesePrompt } from '../src/channels/interaction.ts';
import type { ChannelArtifactSummary, ChannelDeployPort, ChannelSuperAgentTurnResult } from '../src/channels/types.ts';
import { CloudError, isCloudError } from '../src/contracts/errors.ts';
import { createLocalPersonalAgentStore } from '../src/personal-agent/local-store.ts';
import { createPersonalAgentRuntime, type PersonalAgentRuntime } from '../src/personal-agent/runtime.ts';
import {
  createInMemoryRateLimiter,
  validateCompactFocus,
  validateExportQueryParams,
  validateMessageId,
  validateSearchQueryParams,
} from '../src/personal-agent/security.ts';
import type { PersonalAgentBrainPort, PersonalAgentChannelPort, PersonalAgentSessionsPort } from '../src/personal-agent/types.ts';
import type { WorkspaceStore } from '../workspace.ts';
import { conversationDigest } from './conversation-digest.ts';
import { createLocalPersonalAgentBrain } from './local-personal-agent-brain.ts';
import { superAgentConversations, type SuperAgentRuntimeContext } from './super-agent.ts';
import { webPublishFor } from './web-publish.ts';

const LOCAL_OWNER = {
  workspaceId: '00000000-0000-4000-8000-000000000001',
  ownerId: '00000000-0000-4000-8000-000000000002',
};

function mapProjectKind(artKind: string): ManagedSessionProjectKind | undefined {
  if (artKind === 'game-project') return 'game';
  if (artKind === 'design-project') return 'design';
  if (artKind === 'motion-project') return 'motion';
  return undefined;
}

function summarizeFullChat(chat: SuperAgentChat): ManagedSessionSummary {
  const latestArt = [...chat.artifacts].reverse().find((a) => mapProjectKind(a.kind) && a.projectId)
    ?? chat.artifacts.at(-1);
  const lastMsg = [...chat.messages]
    .reverse()
    .find((m) => (m.role === 'assistant' || m.role === 'user') && m.text.trim().length > 0);
  const projectKind = latestArt ? mapProjectKind(latestArt.kind) : undefined;
  return {
    chatId: chat.id,
    title: chat.title || 'Untitled session',
    state: chat.state,
    updatedAt: new Date(chat.updatedAt || Date.now()).toISOString(),
    messageCount: chat.messages.filter((m) => m.role !== 'tool' && m.role !== 'reasoning').length,
    artifactCount: chat.artifacts.length,
    pendingApprovalCount: chat.approvals?.length ?? 0,
    ...(latestArt?.title ? { latestArtifactTitle: latestArt.title } : {}),
    ...(projectKind && latestArt?.projectId ? { latestProjectKind: projectKind, latestProjectId: latestArt.projectId } : {}),
    ...(lastMsg ? { previewText: lastMsg.text.replace(/\s+/g, ' ').trim().slice(0, 140) } : {}),
  };
}

function mapChatToTurnResult(chat: SuperAgentChat): ChannelSuperAgentTurnResult {
  let lastUserIdx = -1;
  for (let i = chat.messages.length - 1; i >= 0; i -= 1) {
    if (chat.messages[i]?.role === 'user') { lastUserIdx = i; break; }
  }
  const assistantText = chat.messages
    .slice(lastUserIdx + 1)
    .filter((m) => m.role === 'assistant' && m.text.trim().length > 0)
    .map((m) => m.text.trim())
    .join('\n\n')
    .trim();
  const artifacts: ChannelArtifactSummary[] = chat.artifacts.map((art) => {
    const fallbackBase = art.assetId && art.versionId
      ? `/motion-api/assets/${encodeURIComponent(art.assetId)}/versions/${encodeURIComponent(art.versionId)}/file`
      : undefined;
    return {
      id: art.id,
      kind: art.kind,
      title: art.title,
      projectId: art.projectId,
      assetId: art.assetId,
      versionId: art.versionId,
      sessionId: art.sessionId,
      jobId: art.jobId,
      url: art.url ?? fallbackBase,
      previewUrl: art.previewUrl ?? fallbackBase,
      downloadUrl: art.downloadUrl ?? (fallbackBase ? `${fallbackBase}?download=1` : undefined),
      mimeType: art.mimeType,
      width: art.width,
      height: art.height,
      durationSec: art.durationSec,
    };
  });
  return {
    chatId: chat.id,
    state: chat.state,
    assistantText,
    error: chat.error,
    artifacts,
    approvals: (chat.approvals ?? []).map((a) => ({
      id: a.id,
      title: a.title,
      target: a.target,
      estimatedCredits: a.estimatedCredits,
    })),
  };
}

async function waitForTurnSettledOrWaiting(
  manager: ReturnType<typeof superAgentConversations>,
  chatId: string,
  timeoutMs = 15 * 60_000,
  onProgress?: (event: { step: string; note?: string; phase: 'worker' }) => Promise<void> | void,
  isZh = true,
): Promise<SuperAgentChat> {
  const deadline = Date.now() + timeoutMs;
  let seenMsgCount = -1;
  while (Date.now() < deadline) {
    const chat = await manager.get(chatId);
    if (onProgress && Array.isArray(chat.messages)) {
      if (seenMsgCount < 0) {
        let lastUserIdx = -1;
        for (let i = chat.messages.length - 1; i >= 0; i -= 1) {
          if (chat.messages[i]?.role === 'user') { lastUserIdx = i; break; }
        }
        seenMsgCount = lastUserIdx + 1;
      }
      if (chat.messages.length > seenMsgCount) {
        const freshMsgs = chat.messages.slice(seenMsgCount);
        seenMsgCount = chat.messages.length;
        for (const m of freshMsgs) {
          const humanized = humanizeWorkerStep({ role: m.role, text: m.text ?? '' }, isZh);
          if (!humanized) continue;
          try {
            await onProgress({
              step: humanized.step ?? '',
              ...(humanized.note ? { note: humanized.note } : {}),
              phase: 'worker',
            });
          } catch {
            // Never disrupt settlement polling due to progress callback errors.
          }
        }
      }
    }
    if (chat.state !== 'running') return chat;
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
  return manager.get(chatId);
}

export type LocalPersonalAgentHostDeps = {
  store: WorkspaceStore;
  getOrigin: () => string;
  getRuntime: () => SuperAgentRuntimeContext;
  getAccount?: () => Parameters<typeof webPublishFor>[1];
};

type LocalPersonalAgentHost = {
  runtime: PersonalAgentRuntime;
  brain: PersonalAgentBrainPort;
};

const hosts = new Map<string, LocalPersonalAgentHost>();

function getOrCreateHost(deps: LocalPersonalAgentHostDeps): LocalPersonalAgentHost {
  const rootDir = (deps.store.workspaceStore ?? deps.store).directory;
  const existing = hosts.get(rootDir);
  if (existing) return existing;

  const paStore = createLocalPersonalAgentStore(rootDir);

  const sessions: PersonalAgentSessionsPort = {
    async listSessions() {
      const manager = superAgentConversations(deps.store);
      const summaries = await manager.list();
      const detailed = await Promise.all(
        summaries.slice(0, 40).map(async (s) => {
          try {
            return summarizeFullChat(await manager.get(s.id));
          } catch {
            return {
              chatId: s.id,
              title: s.title || 'Untitled session',
              state: s.state,
              updatedAt: new Date(s.updatedAt || Date.now()).toISOString(),
              messageCount: s.messageCount,
              artifactCount: s.artifactCount,
              pendingApprovalCount: 0,
            } satisfies ManagedSessionSummary;
          }
        }),
      );
      return detailed;
    },

    async inspectSession(_owner, chatId): Promise<ManagedSessionDetail | null> {
      const manager = superAgentConversations(deps.store);
      try {
        const chat = await manager.get(chatId);
        return {
          ...summarizeFullChat(chat),
          digest: conversationDigest(chat),
          artifacts: chat.artifacts.map((art) => {
            const fallbackBase = art.assetId && art.versionId
              ? `/motion-api/assets/${encodeURIComponent(art.assetId)}/versions/${encodeURIComponent(art.versionId)}/file`
              : undefined;
            return {
              id: art.id,
              kind: art.kind,
              title: art.title,
              projectId: art.projectId,
              assetId: art.assetId,
              versionId: art.versionId,
              mimeType: art.mimeType,
              width: art.width,
              height: art.height,
              durationSec: art.durationSec,
              url: art.url ?? fallbackBase,
              previewUrl: art.previewUrl ?? fallbackBase,
              downloadUrl: art.downloadUrl ?? (fallbackBase ? `${fallbackBase}?download=1` : undefined),
            };
          }),
          approvals: (chat.approvals ?? []).map((a) => ({
            id: a.id,
            title: a.title,
            target: a.target,
            estimatedCredits: a.estimatedCredits,
          })),
        };
      } catch {
        return null;
      }
    },

    async searchSessions(owner, query) {
      const all = await sessions.listSessions(owner);
      const needle = query.trim().toLowerCase();
      if (!needle) return all;
      return all.filter((s) =>
        s.title.toLowerCase().includes(needle)
        || (s.previewText?.toLowerCase().includes(needle) ?? false)
        || (s.latestArtifactTitle?.toLowerCase().includes(needle) ?? false)
        || s.chatId.toLowerCase().includes(needle),
      );
    },

    async createAndRunSession(_owner, input) {
      const manager = superAgentConversations(deps.store);
      const runtime = deps.getRuntime();
      const chat = await manager.createAndStart(
        { title: input.title },
        {
          text: input.text,
          hiddenInstructions: input.hiddenInstructions,
          requestId: input.requestId,
          model: input.model,
          ...(input.paidGenerationPolicy ? { paidGenerationPolicy: input.paidGenerationPolicy } : {}),
          ...(input.attachments?.length ? { attachments: input.attachments as unknown as SuperAgentResourceAttachment[] } : {}),
          interactionTrack: 'direct',
          supportsChoiceCard: false,
        },
        runtime,
      );
      return mapChatToTurnResult(await waitForTurnSettledOrWaiting(manager, chat.id));
    },

    async sendToSession(_owner, input) {
      const manager = superAgentConversations(deps.store);
      const runtime = deps.getRuntime();
      const turnInput = {
        text: input.text,
        hiddenInstructions: input.hiddenInstructions,
        requestId: input.requestId,
        model: input.model,
        ...(input.paidGenerationPolicy ? { paidGenerationPolicy: input.paidGenerationPolicy } : {}),
        ...(input.attachments?.length ? { attachments: input.attachments as unknown as SuperAgentResourceAttachment[] } : {}),
        interactionTrack: 'direct' as const,
        supportsChoiceCard: false,
      };
      let chat: SuperAgentChat;
      try {
        chat = await manager.start(input.chatId, turnInput, runtime);
      } catch {
        chat = await manager.createAndStart({ title: input.title || input.text.slice(0, 48) }, turnInput, runtime);
      }
      return mapChatToTurnResult(await waitForTurnSettledOrWaiting(manager, chat.id));
    },

    async stopSession(_owner, chatId) {
      const manager = superAgentConversations(deps.store);
      await manager.stop(chatId, undefined, 'cancelled', { userCancelled: true });
    },

    async answerSessionApproval(_owner, chatId, approvalId, accepted) {
      const manager = superAgentConversations(deps.store);
      await manager.answer(chatId, approvalId, accepted, false);
      return mapChatToTurnResult(await waitForTurnSettledOrWaiting(manager, chatId));
    },

    async renameSession(_owner, chatId, title) {
      const manager = superAgentConversations(deps.store);
      try {
        await manager.update(chatId, { title });
        return true;
      } catch {
        return false;
      }
    },

    async startAsyncSession(_owner, input, onSettled, onProgress) {
      const manager = superAgentConversations(deps.store);
      const runtime = deps.getRuntime();
      const turnInput = {
        text: input.text,
        hiddenInstructions: input.hiddenInstructions,
        requestId: input.requestId,
        model: input.model,
        ...(input.paidGenerationPolicy ? { paidGenerationPolicy: input.paidGenerationPolicy } : {}),
        ...(input.attachments?.length ? { attachments: input.attachments as unknown as SuperAgentResourceAttachment[] } : {}),
        interactionTrack: 'direct' as const,
        supportsChoiceCard: false,
      };
      let chat: SuperAgentChat;
      if (input.chatId) {
        try {
          chat = await manager.start(input.chatId, turnInput, runtime);
        } catch {
          chat = await manager.createAndStart({ title: input.title }, turnInput, runtime);
        }
      } else {
        chat = await manager.createAndStart({ title: input.title }, turnInput, runtime);
      }
      const isZh = isChinesePrompt(input.text);
      // Run settlement tracking detached so the Personal Agent thread stays instantly responsive.
      void waitForTurnSettledOrWaiting(manager, chat.id, 15 * 60_000, onProgress, isZh)
        .then((settled) => onSettled(mapChatToTurnResult(settled)))
        .catch((err) => onSettled({
          chatId: chat.id,
          state: 'failed',
          assistantText: '',
          error: err instanceof Error ? err.message : 'Background task failed.',
          artifacts: [],
          approvals: [],
        }));
      return { chatId: chat.id, state: chat.state };
    },
  };

  const deploy: ChannelDeployPort = {
    async publishProject(_owner, input) {
      if (!deps.getAccount) {
        return { status: 'not_published', targetKind: input.targetKind, projectId: input.projectId, message: 'Sign in inside Studio to publish.' };
      }
      try {
        const svc = webPublishFor(rootDir, deps.getAccount());
        const status = await svc.status({
          kind: input.targetKind,
          id: input.projectId,
          entryPath: 'index.html',
        });
        const active = status.active;
        if (active?.status === 'published' && active.url) {
          return {
            status: 'published',
            url: active.url,
            targetKind: input.targetKind,
            projectId: input.projectId,
          };
        }
        return {
          status: 'not_published',
          url: active?.url ?? null,
          targetKind: input.targetKind,
          projectId: input.projectId,
          message: 'Open this project in Studio and click Publish to create its public link.',
        };
      } catch (error) {
        return {
          status: 'not_published',
          targetKind: input.targetKind,
          projectId: input.projectId,
          message: error instanceof Error ? error.message : 'Publish failed.',
        };
      }
    },

    async stopPublication(_owner, input) {
      if (!deps.getAccount) {
        return { status: 'not_published', targetKind: input.targetKind, projectId: input.projectId };
      }
      const svc = webPublishFor(rootDir, deps.getAccount());
      await svc.unpublish({ kind: input.targetKind, id: input.projectId, entryPath: 'index.html' });
      return { status: 'stopped', targetKind: input.targetKind, projectId: input.projectId };
    },

    async getPublicationStatus(_owner, input) {
      if (!deps.getAccount) {
        return { status: 'not_published', targetKind: input.targetKind, projectId: input.projectId };
      }
      const svc = webPublishFor(rootDir, deps.getAccount());
      const status = await svc.status({ kind: input.targetKind, id: input.projectId, entryPath: 'index.html' });
      return {
        status: status.active?.status === 'published' ? 'published' : 'not_published',
        url: status.active?.url ?? null,
        targetKind: input.targetKind,
        projectId: input.projectId,
      };
    },
  };

  const brain = createLocalPersonalAgentBrain(deps.store);
  const runtime = createPersonalAgentRuntime({
    store: paStore,
    sessions,
    deploy,
    publicOrigin: deps.getOrigin(),
    brain,
  });

  const host: LocalPersonalAgentHost = { runtime, brain };
  hosts.set(rootDir, host);
  runtime.startScheduler(LOCAL_OWNER);
  return host;
}

const MAX_PA_BODY_BYTES = 256 * 1024;
const ALLOWED_SESSION_ACTIONS: ReadonlySet<PersonalAgentSessionAction> = new Set([
  'focus',
  'inspect',
  'send',
  'stop',
  'approve',
  'reject',
  'deploy',
]);
const paRateLimiter = createInMemoryRateLimiter();

async function enforcePaRateLimit(
  runtime: PersonalAgentRuntime,
  bucket: string,
  limit: number,
  windowSec: number,
): Promise<void> {
  const res = await paRateLimiter.consume(`pa-${bucket}:${LOCAL_OWNER.workspaceId}:${LOCAL_OWNER.ownerId}`, limit, windowSec * 1000);
  if (!res.allowed) {
    await runtime.recordAuditEvent(LOCAL_OWNER, {
      action: 'security.rate_limited',
      actorSource: 'web',
      outcome: 'blocked',
      detail: { bucket, limit, windowSec, retryAfterSec: res.retryAfterSec },
    });
    throw new CloudError('RATE_LIMITED', 'Too many requests. Try again in a moment.', { status: 429 });
  }
}

function writePaJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

async function readPaJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_PA_BODY_BYTES) {
      throw new PayloadTooLargeError('Request exceeds 256 KiB.');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || '{}');
  } catch {
    throw new CloudError('INVALID_ARGUMENT', 'Expected a valid JSON body.', { status: 400 });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CloudError('INVALID_ARGUMENT', 'Expected a JSON object.', { status: 400 });
  }
  return parsed as Record<string, unknown>;
}

export function getLocalPersonalAgentPort(deps: LocalPersonalAgentHostDeps): PersonalAgentChannelPort {
  return getOrCreateHost(deps).runtime.channelPort;
}

export async function handleLocalPersonalAgentHttp(
  req: IncomingMessage,
  res: ServerResponse,
  deps: LocalPersonalAgentHostDeps,
): Promise<void> {
  const host = getOrCreateHost(deps);
  const runtime = host.runtime;
  const rawUrl = new URL(req.url || '/', deps.getOrigin());
  const subPath = rawUrl.pathname.replace(/^\/(?:motion|design|cloud)-api\/personal-agent/, '') || '/';
  const method = (req.method || 'GET').toUpperCase();
  const segments = subPath.split('/').filter(Boolean).map((s) => decodeURIComponent(s));

  try {
    if (segments.length === 0 && method === 'GET') {
      const locale = rawUrl.searchParams.get('locale')?.trim()
        || (typeof req.headers['accept-language'] === 'string' ? req.headers['accept-language'] : undefined);
      writePaJson(res, 200, await runtime.getState(LOCAL_OWNER, { locale }));
      return;
    }

    if (segments.length === 1 && segments[0] === 'profile' && method === 'PATCH') {
      const body = await readPaJsonObject(req);
      writePaJson(res, 200, await runtime.updateProfile(LOCAL_OWNER, {
        name: typeof body.name === 'string' ? body.name : undefined,
        activeWorkerChatId: body.activeWorkerChatId === null
          ? null
          : typeof body.activeWorkerChatId === 'string'
            ? body.activeWorkerChatId
            : undefined,
        paused: typeof body.paused === 'boolean' ? body.paused : undefined,
        persona: typeof body.persona === 'string' ? body.persona.slice(0, 2000) : undefined,
        proactivePushEnabled: typeof body.proactivePushEnabled === 'boolean'
          ? body.proactivePushEnabled
          : undefined,
      }));
      return;
    }

    if (segments.length === 1 && segments[0] === 'activities' && method === 'GET') {
      writePaJson(res, 200, { activities: await runtime.listActivities(LOCAL_OWNER) });
      return;
    }

    if (segments.length === 1 && segments[0] === 'schedules') {
      if (method === 'GET') {
        writePaJson(res, 200, { schedules: await runtime.listSchedules(LOCAL_OWNER) });
        return;
      }
      if (method === 'POST') {
        const body = await readPaJsonObject(req);
        const cadenceValues = new Set<PersonalAgentScheduleCadence>(['once', 'hourly', 'daily', 'weekly']);
        const kindValues = new Set<PersonalAgentScheduleKind>(['briefing', 'creative_task', 'check_in', 'reminder']);
        const state = await runtime.createSchedule(LOCAL_OWNER, {
          presetId: typeof body.presetId === 'string' ? body.presetId : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
          prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
          kind: typeof body.kind === 'string' && kindValues.has(body.kind as PersonalAgentScheduleKind)
            ? body.kind as PersonalAgentScheduleKind
            : undefined,
          cadence: typeof body.cadence === 'string' && cadenceValues.has(body.cadence as PersonalAgentScheduleCadence)
            ? body.cadence as PersonalAgentScheduleCadence
            : undefined,
          scheduleLabel: typeof body.scheduleLabel === 'string' ? body.scheduleLabel : undefined,
        });
        writePaJson(res, 201, state);
        return;
      }
    }

    if (segments.length === 2 && segments[0] === 'schedules') {
      const id = segments[1]!;
      if (method === 'PATCH') {
        const body = await readPaJsonObject(req);
        const statusValues = new Set<PersonalAgentScheduleStatus>(['active', 'paused', 'completed']);
        const cadenceValues = new Set<PersonalAgentScheduleCadence>(['once', 'hourly', 'daily', 'weekly']);
        writePaJson(res, 200, await runtime.updateSchedule(LOCAL_OWNER, id, {
          title: typeof body.title === 'string' ? body.title : undefined,
          description: typeof body.description === 'string' ? body.description : undefined,
          prompt: typeof body.prompt === 'string' ? body.prompt : undefined,
          scheduleLabel: typeof body.scheduleLabel === 'string' ? body.scheduleLabel : undefined,
          status: typeof body.status === 'string' && statusValues.has(body.status as PersonalAgentScheduleStatus)
            ? body.status as PersonalAgentScheduleStatus
            : undefined,
          cadence: typeof body.cadence === 'string' && cadenceValues.has(body.cadence as PersonalAgentScheduleCadence)
            ? body.cadence as PersonalAgentScheduleCadence
            : undefined,
        }));
        return;
      }
      if (method === 'DELETE') {
        writePaJson(res, 200, await runtime.deleteSchedule(LOCAL_OWNER, id));
        return;
      }
    }

    if (segments.length === 3 && segments[0] === 'schedules' && segments[2] === 'run' && method === 'POST') {
      writePaJson(res, 200, await runtime.runScheduleNow(LOCAL_OWNER, segments[1]!));
      return;
    }

    if (segments.length === 3 && segments[0] === 'briefs' && segments[2] === 'feedback' && method === 'POST') {
      const body = await readPaJsonObject(req);
      const feedback = body.feedback === 'up' || body.feedback === 'down' || body.feedback === 'dismiss'
        ? body.feedback as PersonalAgentBriefFeedback
        : undefined;
      if (!feedback) {
        throw new CloudError('INVALID_ARGUMENT', 'feedback must be up, down, or dismiss.', { status: 400 });
      }
      writePaJson(res, 200, await runtime.recordBriefFeedback(LOCAL_OWNER, segments[1]!, feedback));
      return;
    }

    if (segments.length === 1 && segments[0] === 'turns' && method === 'POST') {
      await enforcePaRateLimit(runtime, 'turn', 60, 60);
      const body = await readPaJsonObject(req);
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text) {
        throw new CloudError('INVALID_ARGUMENT', 'Message text is required.', { status: 400 });
      }
      const policy = body.paidGenerationPolicy === 'auto' || body.paidGenerationPolicy === 'ask' || body.paidGenerationPolicy === 'forbid'
        ? body.paidGenerationPolicy
        : undefined;
      const result = await runtime.handleTurn(LOCAL_OWNER, {
        text: text.slice(0, 8000),
        activeWorkerChatId: body.activeWorkerChatId === null
          ? null
          : typeof body.activeWorkerChatId === 'string'
            ? body.activeWorkerChatId
            : undefined,
        replyToMessageId: typeof body.replyToMessageId === 'string' && body.replyToMessageId.trim()
          ? body.replyToMessageId.trim()
          : undefined,
        model: typeof body.model === 'string' ? body.model : undefined,
        paidGenerationPolicy: policy,
        locale: typeof body.locale === 'string' ? body.locale : undefined,
      }, { kind: 'web' });
      writePaJson(res, 200, {
        userMessage: result.userMessage,
        assistantMessage: result.assistantMessage,
        state: result.state,
      });
      return;
    }

    if (segments.length === 1 && segments[0] === 'sessions' && method === 'GET') {
      writePaJson(res, 200, { sessions: await runtime.listSessions(LOCAL_OWNER) });
      return;
    }

    if (segments.length === 2 && segments[0] === 'sessions' && method === 'GET') {
      const detail = await runtime.inspectSession(LOCAL_OWNER, segments[1]!);
      if (!detail) {
        throw new CloudError('NOT_FOUND', 'Session not found.', { status: 404 });
      }
      writePaJson(res, 200, { session: detail });
      return;
    }

    if (segments.length === 3 && segments[0] === 'sessions' && segments[2] === 'action' && method === 'POST') {
      const body = await readPaJsonObject(req);
      const action = typeof body.action === 'string' ? body.action as PersonalAgentSessionAction : undefined;
      if (!action || !ALLOWED_SESSION_ACTIONS.has(action)) {
        throw new CloudError('INVALID_ARGUMENT', 'Unsupported session action.', { status: 400 });
      }
      writePaJson(res, 200, await runtime.runSessionAction(LOCAL_OWNER, segments[1]!, {
        action,
        text: typeof body.text === 'string' ? body.text : undefined,
        approvalId: typeof body.approvalId === 'string' ? body.approvalId : undefined,
      }));
      return;
    }

    if (segments.length === 1 && segments[0] === 'memories') {
      if (method === 'GET') {
        writePaJson(res, 200, await runtime.listMemories(LOCAL_OWNER));
        return;
      }
      if (method === 'PUT') {
        const body = await readPaJsonObject(req);
        if (!isPersonalAgentMemoryScope(body.scope)) {
          throw new CloudError('INVALID_ARGUMENT', 'scope must be user_profile or working_memory.', { status: 400 });
        }
        writePaJson(res, 200, await runtime.upsertMemory(LOCAL_OWNER, {
          scope: body.scope,
          key: typeof body.key === 'string' ? body.key : '',
          content: typeof body.content === 'string' ? body.content : '',
        }));
        return;
      }
    }

    if (segments.length === 2 && segments[0] === 'memories' && method === 'DELETE') {
      writePaJson(res, 200, await runtime.deleteMemory(LOCAL_OWNER, segments[1]!));
      return;
    }

    if (segments.length === 1 && segments[0] === 'messages' && method === 'GET') {
      const rawBefore = rawUrl.searchParams.get('before')?.trim();
      const rawAfter = rawUrl.searchParams.get('after')?.trim();
      const beforeId = rawBefore ? validateMessageId(rawBefore) : undefined;
      const afterId = rawAfter ? validateMessageId(rawAfter) : undefined;
      const rawLimit = Number(rawUrl.searchParams.get('limit') ?? '40');
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 40;
      writePaJson(res, 200, await runtime.listMessagesPage(LOCAL_OWNER, { beforeId, afterId, limit }));
      return;
    }

    if (segments.length === 2 && segments[0] === 'messages' && segments[1] === 'search' && method === 'GET') {
      await enforcePaRateLimit(runtime, 'search', 40, 60);
      const q = (key: string) => rawUrl.searchParams.get(key) ?? undefined;
      const params = validateSearchQueryParams({
        q: q('q'),
        role: q('role'),
        platform: q('platform'),
        workerChatId: q('workerChatId'),
        hasArtifacts: q('hasArtifacts'),
        since: q('since'),
        until: q('until'),
        limit: q('limit'),
      });
      const hits = await runtime.searchMessages(LOCAL_OWNER, params);
      await runtime.recordAuditEvent(LOCAL_OWNER, {
        action: 'archive.search',
        actorSource: 'web',
        outcome: 'allowed',
        detail: {
          query: params.query.slice(0, 80),
          hitCount: hits.length,
          ...(params.platform ? { platform: params.platform } : {}),
        },
      });
      writePaJson(res, 200, { query: params.query, hits });
      return;
    }

    if (segments.length === 2 && segments[0] === 'messages' && segments[1] === 'export' && method === 'GET') {
      await enforcePaRateLimit(runtime, 'export', 5, 300);
      const q = (key: string) => rawUrl.searchParams.get(key) ?? undefined;
      const params = validateExportQueryParams({
        format: q('format'),
        since: q('since'),
        until: q('until'),
        platform: q('platform'),
        after: q('after'),
        limit: q('limit'),
        redactSecrets: q('redactSecrets'),
      });
      const result = await runtime.exportMessages(LOCAL_OWNER, {
        since: params.since,
        until: params.until,
        platform: params.platform,
        afterId: params.afterId,
        limit: params.limit,
        redactSecrets: params.redactSecrets,
        actorSource: 'web',
      });
      if (params.format === 'jsonl') {
        const body = result.messages.map((m) => JSON.stringify(m)).join('\n');
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Content-Disposition': 'attachment; filename="odi-archive.jsonl"',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }
      writePaJson(res, 200, result);
      return;
    }

    if (segments.length === 3 && segments[0] === 'messages' && segments[1] === 'around' && method === 'GET') {
      const messageId = validateMessageId(segments[2]!);
      const rawRadius = Number(rawUrl.searchParams.get('radius') ?? '6');
      const radius = Number.isFinite(rawRadius) ? Math.max(1, Math.min(20, Math.floor(rawRadius))) : 6;
      writePaJson(res, 200, await runtime.listMessagesAround(LOCAL_OWNER, messageId, radius));
      return;
    }

    if (segments.length === 2 && segments[0] === 'messages' && method === 'DELETE') {
      await enforcePaRateLimit(runtime, 'delete', 30, 60);
      const messageId = validateMessageId(segments[1]!);
      writePaJson(res, 200, await runtime.deleteMessage(LOCAL_OWNER, messageId, 'web'));
      return;
    }

    if (segments.length === 3 && segments[0] === 'messages' && segments[2] === 'reactions' && method === 'POST') {
      const body = await readPaJsonObject(req);
      const emoji = typeof body.emoji === 'string' ? body.emoji.trim() : '';
      if (!emoji) {
        throw new CloudError('INVALID_ARGUMENT', 'emoji is required.', { status: 400 });
      }
      writePaJson(res, 200, await runtime.toggleMessageReaction(LOCAL_OWNER, segments[1]!, emoji));
      return;
    }

    if (segments.length === 1 && segments[0] === 'compactions' && method === 'GET') {
      writePaJson(res, 200, await runtime.listCompactions(LOCAL_OWNER));
      return;
    }

    if (segments.length === 1 && segments[0] === 'compact' && method === 'POST') {
      await enforcePaRateLimit(runtime, 'compact', 10, 60);
      const body = await readPaJsonObject(req);
      const focus = validateCompactFocus(body.focus);
      const keepRecent = typeof body.keepRecent === 'number' && Number.isFinite(body.keepRecent)
        ? Math.max(0, Math.floor(body.keepRecent))
        : undefined;
      writePaJson(res, 200, await runtime.compactNow(LOCAL_OWNER, { trigger: 'manual', focus, keepRecent }));
      return;
    }

    if (segments.length === 1 && segments[0] === 'audit' && method === 'GET') {
      const rawLimit = Number(rawUrl.searchParams.get('limit') ?? '50');
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50;
      writePaJson(res, 200, { events: await runtime.listAuditLogs(LOCAL_OWNER, limit) });
      return;
    }

    writePaJson(res, 404, { code: 'NOT_FOUND', error: 'Personal Agent route not found.' });
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      writePaJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', error: err.message });
      return;
    }
    if (isCloudError(err)) {
      writePaJson(res, err.status, err.toJSON());
      return;
    }
    console.error('[personal-agent] Unhandled local route error:', err);
    writePaJson(res, 500, { error: { code: 'INTERNAL', message: 'Unexpected server error' } });
  }
}

export async function closeLocalPersonalAgentFor(rootDir: string): Promise<void> {
  const host = hosts.get(rootDir);
  host?.runtime.stopScheduler();
  await host?.brain.close?.();
  hosts.delete(rootDir);
}
