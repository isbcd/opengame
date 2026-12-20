/**
 * Local / desktop Personal Agent host (`server.ts` adapter).
 *
 * Wraps the existing local `superAgentConversations(store)`,
 * `conversationDigest(chat)`, and `webPublishFor(...)` services so the
 * Personal Agent reads and coordinates real local `SuperAgentChat` sessions.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  ManagedSessionDetail,
  ManagedSessionProjectKind,
  ManagedSessionSummary,
} from '../shared/personal-agent.ts';
import type { SuperAgentChat } from '../shared/super-agent.ts';
import { humanizeWorkerStep, isChinesePrompt } from '../src/channels/interaction.ts';
import type { ChannelArtifactSummary, ChannelDeployPort, ChannelSuperAgentTurnResult } from '../src/channels/types.ts';
import type { AuthContext } from '../src/contracts/auth.ts';
import { createLocalPersonalAgentStore } from '../src/personal-agent/local-store.ts';
import { createPersonalAgentRoutes } from '../src/personal-agent/routes.ts';
import { createPersonalAgentRuntime, type PersonalAgentRuntime } from '../src/personal-agent/runtime.ts';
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
  app: ReturnType<typeof createPersonalAgentRoutes>;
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
          paidGenerationPolicy: input.paidGenerationPolicy,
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
        paidGenerationPolicy: input.paidGenerationPolicy,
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
        paidGenerationPolicy: input.paidGenerationPolicy,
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

  const app = createPersonalAgentRoutes({
    runtime,
    auth: async (c, next) => {
      const authCtx: AuthContext = {
        workspaceId: LOCAL_OWNER.workspaceId,
        userId: LOCAL_OWNER.ownerId,
        role: 'owner',
        scopes: ['projects:read', 'projects:write', 'mcp:tools'],
        authMode: 'dev',
        authMethod: 'dev_bypass',
        entry: 'web',
        effectiveWriteAccess: 'writable',
      };
      c.set('auth', authCtx);
      await next();
    },
  });

  const host: LocalPersonalAgentHost = { runtime, brain, app };
  hosts.set(rootDir, host);
  runtime.startScheduler(LOCAL_OWNER);
  return host;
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
  const rawUrl = new URL(req.url || '/', deps.getOrigin());
  const subPath = rawUrl.pathname.replace(/^\/(?:motion|design|cloud)-api\/personal-agent/, '') || '/';
  const targetUrl = new URL(`${subPath}${rawUrl.search}`, deps.getOrigin());

  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else if (typeof v === 'string') {
      headers.set(k, v);
    }
  }

  const method = req.method || 'GET';
  let body: Uint8Array | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    body = Buffer.concat(chunks);
  }

  const fetchReq = new Request(targetUrl.toString(), {
    method,
    headers,
    ...(body && body.byteLength > 0 ? { body: new Uint8Array(body) } : {}),
  });
  const response = await host.app.fetch(fetchReq);
  const outHeaders: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    outHeaders[key] = value;
  });
  res.writeHead(response.status, outHeaders);
  res.end(Buffer.from(await response.arrayBuffer()));
}

export async function closeLocalPersonalAgentFor(rootDir: string): Promise<void> {
  const host = hosts.get(rootDir);
  host?.runtime.stopScheduler();
  await host?.brain.close?.();
  hosts.delete(rootDir);
}
