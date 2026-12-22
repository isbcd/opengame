import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createTurnJobConsumerHandler,
  createWorkerTurnJobBridge,
} from '../../src/channels/cloud-turn-job-bridge.ts';
import { createLocalChannelCoordinator } from '../../src/channels/stores/redis-coord.ts';
import { createInMemoryCloudTurnJobPort } from '../../src/channels/turn-job-port.ts';
import type { OutboundChannelMessage } from '../../src/channels/types.ts';
import { startChannelsWorker, validateChannelsWorkerEncryptionKey } from '../../src/entrypoints/worker-channels.ts';
import { runWorkerEntrypoint } from '../../src/entrypoints/worker.ts';
import { nodeHttpFetch } from '../harness/channel-simulator.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('worker encryption startup is fail-closed', () => {
  assert.throws(() => validateChannelsWorkerEncryptionKey({}), /ENCRYPTION_KEY/);
  validateChannelsWorkerEncryptionKey({ CHANNEL_CREDENTIAL_ENCRYPTION_KEY: 'v2:' + 'x'.repeat(32) });
});

test('worker exposes health and readiness probes', async () => {
  const worker = startChannelsWorker({ port: 0, host: '127.0.0.1' });
  const { port } = await worker.ready;
  assert.equal((await nodeHttpFetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  assert.equal((await nodeHttpFetch(`http://127.0.0.1:${port}/readyz`)).status, 200);
  await worker.shutdown();
});

test('worker.ts dispatches WORKER_ROLE=channels and package.json exposes worker:channels script', async () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  assert.equal(
    pkg.scripts?.['worker:channels'],
    'WORKER_ROLE=channels node --experimental-strip-types src/entrypoints/worker.ts',
  );

  const handle = await runWorkerEntrypoint({
    WORKER_ROLE: 'channels',
    NODE_ENV: 'test',
    PORT: '0',
    BIND_HOST: '127.0.0.1',
    CHANNEL_CREDENTIAL_ENCRYPTION_KEY: 'v1:' + 'k'.repeat(32),
    CHANNELS_WORKER_NO_EXIT: '1',
  });
  assert.equal(handle.role, 'channels');
  assert.ok('port' in handle && handle.port > 0);
  try {
    const hz = await nodeHttpFetch(`http://127.0.0.1:${handle.port}/healthz`);
    assert.equal(hz.status, 200);
    const rz = await nodeHttpFetch(`http://127.0.0.1:${handle.port}/readyz`);
    assert.equal(rz.status, 200);
  } finally {
    await handle.close('test-complete');
  }
});

test('durable turn port deduplicates submissions, consumes jobs, and enforces consumer authorization', async () => {
  const port = createInMemoryCloudTurnJobPort();
  const first = await port.submit({ idempotencyKey: 'same', workspaceId: 'w', channelId: 'c', payload: { text: 'hi' } });
  const second = await port.submit({ idempotencyKey: 'same', workspaceId: 'w', channelId: 'c', payload: { text: 'duplicate' } });
  assert.equal(first.id, second.id);
  const callback = await port.enqueueCallback!({ deliveryId: 'd', jobId: first.id, channelId: 'c', payload: { ok: true } });
  assert.equal((await port.enqueueCallback!({ deliveryId: 'd', jobId: first.id, channelId: 'c', payload: {} })).deliveryId, callback.deliveryId);
  assert.equal((await port.claimPendingCallbacks!(1)).length, 1);

  // Full worker-bridge <-> API consumer round-trip for direct turn, deploy, Odi session, and authz denial
  const livePort = createInMemoryCloudTurnJobPort();
  const upsertedSessions: string[] = [];
  const bridge = createWorkerTurnJobBridge(livePort, { syncTimeoutMs: 5_000 });
  const consumerHandler = createTurnJobConsumerHandler({
    turnJobs: livePort,
    routerDeps: {
      store: {
        upsertSession: async (input: {
          channelId: string;
          externalThreadKey: string;
          externalChatId: string;
          externalSenderId: string;
          externalSenderName?: string | null;
          superAgentChatId: string;
          contextMeta?: Record<string, unknown> | null;
        }) => {
          upsertedSessions.push(input.superAgentChatId);
          return {
            id: 'sess-rec-1',
            channelId: input.channelId,
            externalThreadKey: input.externalThreadKey,
            externalChatId: input.externalChatId,
            externalSenderId: input.externalSenderId,
            externalSenderName: input.externalSenderName ?? null,
            superAgentChatId: input.superAgentChatId,
            contextMeta: input.contextMeta ?? null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
        },
      } as never,
      coordinator: createLocalChannelCoordinator(),
      runner: bridge.runner,
      publicOrigin: 'https://cloud.example.test',
    },
    runner: {
      runTurn: async (_owner, input) => ({
        chatId: input.chatId ?? 'sa-consumed-1',
        state: 'idle',
        assistantText: `Consumed: ${input.text}`,
        artifacts: [],
        approvals: [],
      }),
      stopTurn: async () => {},
      answerApproval: async (_o, chatId) => ({
        chatId,
        state: 'idle',
        assistantText: 'Approved',
        artifacts: [],
        approvals: [],
      }),
      getChat: async () => null,
    },
    deploy: {
      publishProject: async () => ({
        targetKind: 'game',
        projectId: 'proj-1',
        status: 'published',
        url: 'https://play.example.test/proj-1',
        message: 'Published',
      }),
      getPublicationStatus: async () => ({
        targetKind: 'game',
        projectId: 'proj-1',
        status: 'published',
        message: 'Live',
      }),
      stopPublication: async () => ({
        targetKind: 'game',
        projectId: 'proj-1',
        status: 'stopped',
        message: 'Stopped',
      }),
    },
    sessions: {
      listSessions: async () => [{
        chatId: 'sa-odi-1',
        title: 'Odi Task',
        state: 'idle',
        updatedAt: new Date().toISOString(),
        messageCount: 1,
        artifactCount: 0,
        pendingApprovalCount: 0,
      }],
      inspectSession: async () => null,
      searchSessions: async () => [],
      createAndRunSession: async () => ({ chatId: 'sa-odi-2', state: 'idle', assistantText: 'created', artifacts: [], approvals: [] }),
      sendToSession: async () => ({ chatId: 'sa-odi-1', state: 'idle', assistantText: 'sent', artifacts: [], approvals: [] }),
      stopSession: async () => {},
      answerSessionApproval: async () => ({ chatId: 'sa-odi-1', state: 'idle', assistantText: 'approved', artifacts: [], approvals: [] }),
      renameSession: async () => true,
    },
    authorizeActor: async (owner) => (
      owner.ownerId === 'viewer-blocked'
        ? { allowed: false, reason: 'workspace_write_forbidden' }
        : { allowed: true }
    ),
  });

  const consumer = livePort.startConsumer!(consumerHandler, { pollIntervalMs: 20 });
  try {
    // 1. Direct async turn enqueues job -> consumer runs -> enqueues formatted platform callback
    const submitted = await bridge.runner.runTurn(
      { workspaceId: 'ws-1', ownerId: 'owner-1' },
      {
        channelId: 'ch-1',
        title: 'Test turn',
        text: 'Make a runner game',
        requestId: 'req-direct-1',
        inboundContext: {
          platform: 'feishu',
          chatId: 'oc-1',
          threadKey: 'oc-1',
          senderId: 'ou-1',
          chatType: 'group',
        },
      },
    );
    assert.equal(submitted.state, 'running');

    // Wait for callback to appear
    let deliveredPayload: OutboundChannelMessage | null = null;
    for (let i = 0; i < 40; i += 1) {
      const pending = await livePort.claimPendingCallbacks!(5);
      if (pending.length > 0) {
        deliveredPayload = pending[0]!.payload as OutboundChannelMessage;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(deliveredPayload, 'Expected consumer to enqueue formatted callback');
    assert.match(deliveredPayload.text, /Consumed: Make a runner game/);
    assert.deepEqual(upsertedSessions, ['sa-consumed-1']);

    // 2. Deploy & Odi session tools round-trip synchronously through the consumer
    const pub = await bridge.deploy.publishProject(
      { workspaceId: 'ws-1', ownerId: 'owner-1' },
      { targetKind: 'game', projectId: 'proj-1', requireApproval: false, channelPlatform: 'feishu' },
    );
    assert.equal(pub.status, 'published');
    assert.equal(pub.url, 'https://play.example.test/proj-1');

    const listed = await bridge.sessions.listSessions({ workspaceId: 'ws-1', ownerId: 'owner-1' });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.chatId, 'sa-odi-1');

    // 3. Unauthorized viewer turn job fails and enqueues forbidden error callback
    const blocked = await bridge.runner.runTurn(
      { workspaceId: 'ws-1', ownerId: 'viewer-blocked' },
      {
        channelId: 'ch-1',
        title: 'Blocked turn',
        text: 'Should be rejected',
        requestId: 'req-blocked-1',
        inboundContext: {
          platform: 'feishu',
          chatId: 'oc-1',
          threadKey: 'oc-1',
          senderId: 'ou-viewer',
          chatType: 'group',
        },
      },
    );
    let failedJob = await livePort.getJob!(blocked.chatId);
    for (let i = 0; i < 40 && failedJob?.status !== 'failed'; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
      failedJob = await livePort.getJob!(blocked.chatId);
    }
    assert.equal(failedJob?.status, 'failed');
    assert.equal(failedJob?.error, 'workspace_write_forbidden');
  } finally {
    await consumer.stop();
  }
});
