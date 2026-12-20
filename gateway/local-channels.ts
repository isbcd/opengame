/**
 * Local / desktop Channel Bot Gateway host (`server.ts` adapter).
 *
 * Uses encrypted local JSON storage (`createLocalChannelStore`), single-process
 * coordination (`createLocalChannelCoordinator`), and calls the local
 * `superAgentConversations(store)` and `webPublishFor(...)` services directly.
 */
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { AssetLibrary, libraryId } from './asset-library.ts';
import { ChannelCredentialCipher } from '../src/channels/crypto.ts';
import { createChannelGatewayManager, type ChannelGatewayManager } from '../src/channels/gateway-manager.ts';
import { humanizeWorkerStep, isChinesePrompt } from '../src/channels/interaction.ts';
import { createChannelRouter } from '../src/channels/router.ts';
import { createChannelRoutes } from '../src/channels/routes.ts';
import { createChannelService, type ChannelService } from '../src/channels/service.ts';
import { createLocalChannelStore } from '../src/channels/stores/local-store.ts';
import { createLocalChannelCoordinator } from '../src/channels/stores/redis-coord.ts';
import type {
  ChannelArtifactSummary,
  ChannelDeployPort,
  ChannelOwner,
  ChannelSuperAgentRunner,
  ChannelSuperAgentTurnResult,
} from '../src/channels/types.ts';
import type { AuthContext } from '../src/contracts/auth.ts';
import type { SuperAgentChat } from '../shared/super-agent.ts';
import type { WorkspaceStore } from '../workspace.ts';
import { getLocalPersonalAgentPort } from './local-personal-agent.ts';
import { superAgentConversations, type SuperAgentRuntimeContext } from './super-agent.ts';
import { webPublishFor } from './web-publish.ts';

const LOCAL_OWNER: ChannelOwner = {
  workspaceId: '00000000-0000-4000-8000-000000000001',
  ownerId: '00000000-0000-4000-8000-000000000002',
};

function mapChatToTurnResult(chat: SuperAgentChat): ChannelSuperAgentTurnResult {
  const lastUserIdx = (() => {
    for (let i = chat.messages.length - 1; i >= 0; i -= 1) {
      if (chat.messages[i]?.role === 'user') return i;
    }
    return -1;
  })();
  const assistantParts = chat.messages
    .slice(lastUserIdx + 1)
    .filter((m) => m.role === 'assistant' && m.text.trim().length > 0)
    .map((m) => m.text.trim());
  const assistantText = assistantParts.join('\n\n').trim();
  const artifacts: ChannelArtifactSummary[] = chat.artifacts.map((art) => ({
    id: art.id,
    kind: art.kind,
    title: art.title,
    projectId: art.projectId,
    assetId: art.assetId,
    versionId: art.versionId,
    sessionId: art.sessionId,
    jobId: art.jobId,
    url: art.url,
    previewUrl: art.previewUrl,
    downloadUrl: art.downloadUrl,
    mimeType: art.mimeType,
  }));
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
  onProgress?: (label: string) => Promise<void>,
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
          const label = humanized?.step || humanized?.note;
          if (!label) continue;
          try {
            await onProgress(label);
          } catch {
            // Non-fatal progress delivery error.
          }
        }
      }
    }
    if (chat.state !== 'running') {
      return chat;
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
  return manager.get(chatId);
}

type LocalChannelRuntime = {
  service: ChannelService;
  gateway: ChannelGatewayManager;
  app: ReturnType<typeof createChannelRoutes>;
};

const runtimes = new Map<string, LocalChannelRuntime>();

export type LocalChannelsHostDeps = {
  store: WorkspaceStore;
  getOrigin: () => string;
  getRuntime: () => SuperAgentRuntimeContext;
  getAccount?: () => Parameters<typeof webPublishFor>[1];
};

function getOrCreateRuntime(deps: LocalChannelsHostDeps): LocalChannelRuntime {
  const rootDir = (deps.store.workspaceStore ?? deps.store).directory;
  const existing = runtimes.get(rootDir);
  if (existing) return existing;

  const cipher = new ChannelCredentialCipher({
    CHANNEL_CREDENTIAL_ENCRYPTION_KEY: process.env.CHANNEL_CREDENTIAL_ENCRYPTION_KEY,
    PILOT_GRANT_ENCRYPTION_KEY: process.env.PILOT_GRANT_ENCRYPTION_KEY,
    AUTH_MODE: 'dev',
    ALLOW_INSECURE_DEV_AUTH: true,
    NODE_ENV: process.env.NODE_ENV === 'production' ? 'production' : 'development',
  });
  const channelStore = createLocalChannelStore(rootDir, cipher);
  const coordinator = createLocalChannelCoordinator();

  const runner: ChannelSuperAgentRunner = {
    async runTurn(_owner, input) {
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
      const settled = await waitForTurnSettledOrWaiting(
        manager,
        chat.id,
        15 * 60_000,
        input.onProgress,
        isChinesePrompt(input.text),
      );
      return mapChatToTurnResult(settled);
    },

    async stopTurn(_owner, chatId) {
      const manager = superAgentConversations(deps.store);
      await manager.stop(chatId, undefined, 'cancelled', { userCancelled: true });
    },

    async answerApproval(_owner, chatId, approvalId, accepted) {
      const manager = superAgentConversations(deps.store);
      await manager.answer(chatId, approvalId, accepted, false);
      const settled = await waitForTurnSettledOrWaiting(manager, chatId);
      return mapChatToTurnResult(settled);
    },

    async getChat(_owner, chatId) {
      const manager = superAgentConversations(deps.store);
      try {
        return mapChatToTurnResult(await manager.get(chatId));
      } catch {
        return null;
      }
    },

    async readArtifactBytes(_owner, _chatId, artifact) {
      let assetId = artifact.assetId;
      let versionId = artifact.versionId;
      if (!assetId || !versionId) {
        const candidateUrl = artifact.downloadUrl ?? artifact.previewUrl ?? artifact.url ?? '';
        const match = /\/(?:motion-api|cloud-api|api)\/assets\/([a-zA-Z0-9_-]+)\/versions\/([a-zA-Z0-9_-]+)\/(?:file|media)/.exec(candidateUrl);
        if (match) {
          assetId = assetId || match[1];
          versionId = versionId || match[2];
        }
      }
      if (!assetId || !versionId || !libraryId(assetId) || !libraryId(versionId)) return null;
      try {
        const library = new AssetLibrary(deps.store);
        const { filename, version } = await library.resolve({ assetId, versionId }, true);
        const bytes = await readFile(filename);
        return {
          bytes,
          mimeType: version.mimeType || artifact.mimeType || 'application/octet-stream',
          filename: version.filename || artifact.title || `artifact-${assetId}`,
        };
      } catch {
        return null;
      }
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
      const active = status.active;
      return {
        status: active?.status === 'published' ? 'published' : 'not_published',
        url: active?.url ?? null,
        targetKind: input.targetKind,
        projectId: input.projectId,
      };
    },
  };

  const router = createChannelRouter({
    store: channelStore,
    coordinator,
    runner,
    deploy,
    personalAgent: getLocalPersonalAgentPort(deps),
    publicOrigin: deps.getOrigin(),
  });
  const gateway = createChannelGatewayManager({
    store: channelStore,
    coordinator,
    router,
  });
  const service = createChannelService({
    store: channelStore,
    coordinator,
    router,
    gateway,
    publicOrigin: deps.getOrigin(),
  });

  // In local mode, `server.ts` already enforces host/Origin checks; bind a local dev AuthContext.
  const app = createChannelRoutes({
    service,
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

  const entry: LocalChannelRuntime = { service, gateway, app };
  runtimes.set(rootDir, entry);
  if (process.env.CHANNELS_GATEWAY_ENABLED !== '0' && process.env.CHANNELS_GATEWAY_ENABLED !== 'false') {
    void gateway.start().catch(() => {});
  }
  return entry;
}

export async function handleLocalChannelsHttp(
  req: IncomingMessage,
  res: ServerResponse,
  deps: LocalChannelsHostDeps,
): Promise<void> {
  const runtime = getOrCreateRuntime(deps);
  const rawUrl = new URL(req.url || '/', deps.getOrigin());
  const subPath = rawUrl.pathname.replace(/^\/(?:motion|design|cloud)-api\/channels/, '') || '/';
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
  const response = await runtime.app.fetch(fetchReq);
  const outHeaders: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    outHeaders[key] = value;
  });
  res.writeHead(response.status, outHeaders);
  const bytes = Buffer.from(await response.arrayBuffer());
  res.end(bytes);
}

export async function closeLocalChannelsFor(rootDir: string): Promise<void> {
  const entry = runtimes.get(rootDir);
  if (!entry) return;
  runtimes.delete(rootDir);
  await entry.gateway.close().catch(() => {});
}
