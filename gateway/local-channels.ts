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
import { isUuid } from '../shared/project-validation.ts';
import type { ChannelCreateInput, ChannelSimulateInput, ChannelUpdateInput } from '../shared/channels.ts';
import { ChannelCredentialCipher } from '../src/channels/crypto.ts';
import { createChannelGatewayManager, type ChannelGatewayManager } from '../src/channels/gateway-manager.ts';
import { humanizeWorkerStep, isChinesePrompt } from '../src/channels/interaction.ts';
import { createChannelRouter } from '../src/channels/router.ts';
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
import { CloudError, isCloudError } from '../src/contracts/errors.ts';
import type { SuperAgentChat, SuperAgentResourceAttachment } from '../shared/super-agent.ts';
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

    async uploadAttachment(_owner, input) {
      const manager = superAgentConversations(deps.store);
      return await manager.saveUploadedFile(input.filename, input.bytes, input.mimeType);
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

  const entry: LocalChannelRuntime = { service, gateway };
  runtimes.set(rootDir, entry);
  if (process.env.CHANNELS_GATEWAY_ENABLED !== '0' && process.env.CHANNELS_GATEWAY_ENABLED !== 'false') {
    void gateway.start().catch(() => {});
  }
  return entry;
}

const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;
const MAX_MANAGEMENT_BODY_BYTES = 64 * 1024;

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function assertUuidParam(id: string, label = 'channelId'): string {
  if (!isUuid(id)) {
    throw new CloudError('INVALID_ARGUMENT', `${label} must be a valid UUID.`, { status: 400 });
  }
  return id;
}

class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

async function readBodyCapped(req: IncomingMessage, maxBytes: number, errorMessage: string): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new PayloadTooLargeError(errorMessage);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonObjectCapped(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const raw = await readBodyCapped(req, maxBytes, 'Request exceeds 64 KiB.');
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

export async function handleLocalChannelsHttp(
  req: IncomingMessage,
  res: ServerResponse,
  deps: LocalChannelsHostDeps,
): Promise<void> {
  const runtime = getOrCreateRuntime(deps);
  const rawUrl = new URL(req.url || '/', deps.getOrigin());
  const subPath = rawUrl.pathname.replace(/^\/(?:motion|design|cloud)-api\/channels/, '') || '/';
  const method = (req.method || 'GET').toUpperCase();
  const segments = subPath.split('/').filter(Boolean).map((s) => decodeURIComponent(s));

  try {
    // Public webhook ingress: /webhook/:channelId
    if (segments.length === 2 && segments[0] === 'webhook') {
      const channelId = segments[1]!;
      if (!isUuid(channelId)) {
        writeJson(res, 404, { code: 'NOT_FOUND', error: 'Channel not found.' });
        return;
      }
      const rawBody = method === 'GET' || method === 'HEAD'
        ? ''
        : await readBodyCapped(req, MAX_WEBHOOK_BODY_BYTES, 'Webhook payload exceeds 1 MiB.');
      const headers: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        headers[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
      }
      const query: Record<string, string | undefined> = {};
      rawUrl.searchParams.forEach((value, key) => {
        query[key] = value;
      });
      const result = await runtime.service.handleWebhook(channelId, {
        method,
        headers,
        query,
        rawBody,
      });
      res.writeHead(result.status, {
        'Content-Type': 'application/json',
        ...(result.headers ?? {}),
        'Cache-Control': 'no-store',
      });
      res.end(result.body);
      return;
    }

    // Authenticated management routes (in local mode server.ts already enforces host/Origin checks).
    if (segments.length === 0) {
      if (method === 'GET') {
        writeJson(res, 200, await runtime.service.list(LOCAL_OWNER));
        return;
      }
      if (method === 'POST') {
        const body = (await readJsonObjectCapped(req, MAX_MANAGEMENT_BODY_BYTES)) as unknown as ChannelCreateInput;
        writeJson(res, 201, await runtime.service.create(LOCAL_OWNER, body));
        return;
      }
    }

    if (segments.length === 1 && segments[0] === 'test' && method === 'POST') {
      const body = (await readJsonObjectCapped(req, MAX_MANAGEMENT_BODY_BYTES)) as unknown as ChannelCreateInput;
      writeJson(res, 200, await runtime.service.testDraft(LOCAL_OWNER, body));
      return;
    }

    if (segments.length === 2 && segments[0] === 'wechat' && segments[1] === 'qr' && method === 'POST') {
      const body = await readJsonObjectCapped(req, MAX_MANAGEMENT_BODY_BYTES);
      const session = await runtime.service.startWechatQr(LOCAL_OWNER, {
        baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
        channelId: typeof body.channelId === 'string' && isUuid(body.channelId) ? body.channelId : undefined,
      });
      writeJson(res, 201, { session });
      return;
    }

    if (segments.length === 3 && segments[0] === 'wechat' && segments[1] === 'qr' && method === 'GET') {
      const session = await runtime.service.pollWechatQr(LOCAL_OWNER, segments[2]!);
      writeJson(res, 200, { session });
      return;
    }

    if (segments.length === 1) {
      const id = assertUuidParam(segments[0]!);
      if (method === 'GET') {
        writeJson(res, 200, await runtime.service.get(LOCAL_OWNER, id));
        return;
      }
      if (method === 'PATCH') {
        const body = (await readJsonObjectCapped(req, MAX_MANAGEMENT_BODY_BYTES)) as unknown as ChannelUpdateInput;
        writeJson(res, 200, await runtime.service.update(LOCAL_OWNER, id, body));
        return;
      }
      if (method === 'DELETE') {
        writeJson(res, 200, await runtime.service.remove(LOCAL_OWNER, id));
        return;
      }
    }

    if (segments.length === 2) {
      const id = assertUuidParam(segments[0]!);
      const action = segments[1]!;
      if (action === 'test' && method === 'POST') {
        writeJson(res, 200, await runtime.service.testSaved(LOCAL_OWNER, id));
        return;
      }
      if (action === 'reconnect' && method === 'POST') {
        writeJson(res, 200, await runtime.service.reconnect(LOCAL_OWNER, id));
        return;
      }
      if (action === 'simulate' && method === 'POST') {
        const body = (await readJsonObjectCapped(req, MAX_MANAGEMENT_BODY_BYTES)) as unknown as ChannelSimulateInput;
        writeJson(res, 200, await runtime.service.simulateMessage(LOCAL_OWNER, id, body));
        return;
      }
      if (action === 'sessions' && method === 'GET') {
        writeJson(res, 200, await runtime.service.listSessions(LOCAL_OWNER, id));
        return;
      }
      if (action === 'messages' && method === 'GET') {
        writeJson(res, 200, await runtime.service.listMessages(LOCAL_OWNER, id));
        return;
      }
      if (action === 'pairings' && method === 'GET') {
        writeJson(res, 200, await runtime.service.listPairings(LOCAL_OWNER, id));
        return;
      }
    }

    if (segments.length === 3 && segments[1] === 'pairings' && segments[2] === 'invite' && method === 'POST') {
      const id = assertUuidParam(segments[0]!);
      const body = await readJsonObjectCapped(req, MAX_MANAGEMENT_BODY_BYTES);
      writeJson(
        res,
        201,
        await runtime.service.createCollaboratorInvite(
          LOCAL_OWNER,
          id,
          typeof body.note === 'string' ? body.note : undefined,
        ),
      );
      return;
    }

    if (segments.length === 4 && segments[1] === 'pairings' && segments[3] === 'decide' && method === 'POST') {
      const id = assertUuidParam(segments[0]!);
      const pairingId = assertUuidParam(segments[2]!, 'pairingId');
      const body = await readJsonObjectCapped(req, MAX_MANAGEMENT_BODY_BYTES);
      writeJson(res, 200, await runtime.service.decidePairing(LOCAL_OWNER, id, pairingId, body.approved === true));
      return;
    }

    writeJson(res, 404, { code: 'NOT_FOUND', error: 'Channel route not found.' });
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      writeJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', error: err.message });
      return;
    }
    if (isCloudError(err)) {
      writeJson(res, err.status, err.toJSON());
      return;
    }
    console.error('[channels] Unhandled local route error:', err);
    writeJson(res, 500, { code: 'INTERNAL_ERROR', error: 'Channel request failed.' });
  }
}

export async function closeLocalChannelsFor(rootDir: string): Promise<void> {
  const entry = runtimes.get(rootDir);
  if (!entry) return;
  runtimes.delete(rootDir);
  await entry.gateway.close().catch(() => {});
}
