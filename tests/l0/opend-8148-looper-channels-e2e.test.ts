/**
 * OPEND-8148 Looper Channels Integration & E2E Regression Suite:
 * - Real `createApiApp` wired to `FakeAmrBillingServer` via canonical `/v1/chat/completions` (#5)
 * - Real OS subprocess `worker-channels.ts` executing direct turns through API turn-job consumer
 *   AND owner DM turns through PG-backed Odi + Fake AMR Gateway (#1)
 * - Live PG viewer demotion & read-only workspace write authorization enforcement (#3)
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { CLOUD_API_PREFIX } from '../../shared/api-paths.ts';
import { normalizeChannelConfig } from '../../shared/channels.ts';
import { InMemoryAuthCache } from '../../src/auth/store.ts';
import { ChannelCredentialCipher } from '../../src/channels/crypto.ts';
import { createPgChannelStore } from '../../src/channels/stores/pg-store.ts';
import { createApiApp } from '../../src/entrypoints/api.ts';
import { createFeishuSimulator, nodeHttpFetch } from '../harness/channel-simulator.ts';
import type { ReplicaProcessHandle } from '../harness/dual-replica-env.ts';
import { createFakeAmrBillingServer } from '../harness/fake-amr-billing.ts';
import {
  apiPath,
  buildTestConfig,
  INTERNAL_TOKEN,
  KEK_V1,
  setupCloudE2eContext,
  STUB_STORAGE,
  teardownCloudE2eContext,
  waitUntil,
  WORKER_CHANNELS_SCRIPT,
  type CloudE2eContext,
} from '../harness/opend-8148-e2e-helpers.ts';

const FEISHU_OPEN_ORIGIN = ['https://open', 'feishu', 'cn'].join('.');
const CLOUD_PA_BASE = `${CLOUD_API_PREFIX}/personal-agent`;

describe('OPEND-8148 Looper Channels E2E: Real worker-channels Turn Execution, Fake AMR Wiring & PG Write Authz', () => {
  let ctx: CloudE2eContext;

  before(async () => {
    ctx = await setupCloudE2eContext();
  });

  after(async () => {
    await teardownCloudE2eContext(ctx);
  });

  it('createApiApp wires Odi Brain to Fake AMR canonical /v1/chat/completions with x-internal-token and enforces viewer/read-only authz', async () => {
    const fakeAmr = await createFakeAmrBillingServer();
    fakeAmr.setScenario({
      scenario: 'B-1',
      workspaceId: ctx.ownerA.workspaceId,
      replyContent: 'Fake AMR canonical gateway reply OK',
    });

    let runnerCalls = 0;
    const config = buildTestConfig(ctx.env, {
      CHANNEL_CREDENTIAL_ENCRYPTION_KEY: `v1:${KEK_V1}`,
      AMR_API_INTERNAL_URL: fakeAmr.baseUrl,
      OPENDESIGN_INTERNAL_API_TOKEN: INTERNAL_TOKEN,
    });

    let writeAccessMode: 'writable' | 'read_only' = 'writable';
    let api: ReturnType<typeof createApiApp> | null = null;
    try {
      api = createApiApp({
        config,
        db: ctx.dbHandle.db,
        checkDbHealth: ctx.dbHandle.checkHealth,
        checkStorageHealth: async () => true,
        storage: STUB_STORAGE,
        queues: {} as never,
        authStore: ctx.authStore,
        authCache: new InMemoryAuthCache(),
        amrIdentity: {
          isOneTapConfigured: () => false,
          verifyAndEnrichAuthContext: async (_store: unknown, auth: unknown) => auth,
          lookupIdentity: async () => ({
            kind: 'ok',
            data: {
              user: { id: 'app-user-a-owner', oidcSub: 'oidc:app-user-a-owner', email: 'owner-a@opendesign.test' },
              workspace: {
                id: 'ext-ws-a',
                name: 'Workspace Alpha',
                role: 'owner',
                effectiveWriteAccess: writeAccessMode,
              },
            },
          }),
        } as never,
        eventBus: ctx.eventBus,
        channelRedis: ctx.redis,
        channelFetch: nodeHttpFetch,
        channelTurnJobPollMs: 50,
        channelRunner: {
          runTurn: async () => {
            runnerCalls += 1;
            return { chatId: 'sa-should-not-run', state: 'idle', assistantText: 'blocked', artifacts: [], approvals: [] };
          },
          stopTurn: async () => {},
          answerApproval: async () => ({ chatId: 'sa-1', state: 'idle', assistantText: 'ok', artifacts: [], approvals: [] }),
          getChat: async () => null,
        },
        disableWelcomeBootstrap: true,
      });
      // 1. Verify createApiApp -> Fake AMR hits /billing/preflight AND /v1/chat/completions (not legacy model-gateway)
      const turnRes = await api.app.request(`${CLOUD_PA_BASE}/turns`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ctx.ownerA.pat}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: 'Hello Odi via createApiApp' }),
      });
      const turnRaw = await turnRes.text();
      assert.equal(turnRes.status, 200, `Expected 200 from /turns, got ${turnRes.status}: ${turnRaw}`);
      const turnBody = JSON.parse(turnRaw) as {
        assistantMessage?: { text?: string };
        text?: string;
      };
      const replyText = turnBody.assistantMessage?.text ?? turnBody.text ?? JSON.stringify(turnBody);
      assert.match(replyText, /Fake AMR canonical gateway reply OK/);

      const amrState = fakeAmr.getState();
      const requests = amrState.requests;
      const expectedPreflightPath = apiPath('api', 'v1', 'workspaces', ctx.ownerA.workspaceId, 'billing', 'preflight');
      const legacyGatewayPrefix = apiPath('api', 'v1', 'model-gateway');
      assert.ok(
        requests.some((r) => r.path.includes(expectedPreflightPath)),
        'Expected AMR billing preflight call',
      );
      assert.ok(
        requests.some((r) => r.path === '/v1/chat/completions'),
        `Expected canonical /v1/chat/completions call, saw: ${requests.map((r) => r.path).join(', ')}`,
      );
      assert.equal(
        requests.some((r) => r.path.includes(legacyGatewayPrefix)),
        false,
        'Must NOT use legacy model-gateway path',
      );
      assert.equal(amrState.headerViolations.length, 0, 'Must use x-internal-token only (0 Bearer violations)');

      // 2. Verify live PG viewer cannot trigger a channel turn through API wiring
      const cipher = new ChannelCredentialCipher({
        AUTH_MODE: 'oidc',
        ALLOW_INSECURE_DEV_AUTH: false,
        NODE_ENV: 'production',
        APP_DEPLOYMENT_MODE: 'cloud',
        CHANNEL_CREDENTIAL_ENCRYPTION_KEY: `v1:${KEK_V1}`,
      });
      const store = createPgChannelStore(ctx.dbHandle.db, cipher);
      const viewerChannel = await store.create({
        id: randomUUID(),
        workspaceId: ctx.viewerA.workspaceId,
        ownerId: ctx.viewerA.userId,
        platform: 'feishu',
        name: 'Viewer Channel',
        enabled: true,
        transport: 'feishu_ws',
        config: normalizeChannelConfig('feishu', {
          accessPolicy: 'allowlist',
          allowedSenders: ['ou_viewer_sender'],
        }),
        credentials: {
          appId: 'cli_viewer_test',
          appSecret: ['sec', 'viewer', 'test', '999999'].join('_'),
        },
        botIdentity: null,
        webhookSecretHash: null,
      });

      const simRes = await api.services.channelService.simulateMessage(
        { workspaceId: ctx.viewerA.workspaceId, ownerId: ctx.viewerA.userId },
        viewerChannel.id,
        { senderId: 'ou_viewer_sender', chatId: 'oc_viewer_dm', text: 'Create a platformer game' },
      );
      assert.equal(simRes.handled, false);
      assert.equal(simRes.ignoredReason, 'forbidden');

      // 3. Verify read-only workspace blocks even an owner via AMR effectiveWriteAccess
      const ownerChannel = await store.create({
        id: randomUUID(),
        workspaceId: ctx.ownerA.workspaceId,
        ownerId: ctx.ownerA.userId,
        platform: 'feishu',
        name: 'ReadOnly Workspace Owner Channel',
        enabled: false,
        transport: 'feishu_ws',
        config: normalizeChannelConfig('feishu', {
          accessPolicy: 'allowlist',
          allowedSenders: ['ou_owner_ro'],
        }),
        credentials: {
          appId: 'cli_owner_ro',
          appSecret: ['sec', 'owner', 'ro', '888888'].join('_'),
        },
        botIdentity: null,
        webhookSecretHash: null,
      });
      writeAccessMode = 'read_only';
      const roRes = await api.services.channelService.simulateMessage(
        { workspaceId: ctx.ownerA.workspaceId, ownerId: ctx.ownerA.userId },
        ownerChannel.id,
        { senderId: 'ou_owner_ro', chatId: 'oc_owner_ro_dm', text: 'Create a platformer game' },
      );
      assert.equal(roRes.handled, false);
      assert.equal(roRes.ignoredReason, 'forbidden');
      assert.equal(runnerCalls, 0);

      // Clean up viewer/owner test channels so the next test spawns worker-channels with only its own channel enabled
      await store.delete({ workspaceId: ctx.viewerA.workspaceId, ownerId: ctx.viewerA.userId }, viewerChannel.id);
      await store.delete({ workspaceId: ctx.ownerA.workspaceId, ownerId: ctx.ownerA.userId }, ownerChannel.id);
    } finally {
      if (api) {
        await api.services.closeChannelsOdi();
        api.unregisterShelfBridge();
        await api.cloudTracking.shutdown({ timeoutMs: 500 });
      }
      await fakeAmr.close();
    }
  });

  it('real worker-channels subprocess executes direct turns via API turn-job consumer and owner DM via Odi + Fake AMR', async () => {
    const feishuSim = await createFeishuSimulator();
    const fakeAmr = await createFakeAmrBillingServer();
    fakeAmr.setScenario({
      scenario: 'B-1',
      workspaceId: ctx.ownerA.workspaceId,
      replyContent: 'Odi DM reply from worker-channels via Fake AMR!',
    });

    const cipher = new ChannelCredentialCipher({
      AUTH_MODE: 'oidc',
      ALLOW_INSECURE_DEV_AUTH: false,
      NODE_ENV: 'production',
      APP_DEPLOYMENT_MODE: 'cloud',
      CHANNEL_CREDENTIAL_ENCRYPTION_KEY: `v1:${KEK_V1}`,
    });
    const store = createPgChannelStore(ctx.dbHandle.db, cipher);
    const createdChannel = await store.create({
      id: randomUUID(),
      workspaceId: ctx.ownerA.workspaceId,
      ownerId: ctx.ownerA.userId,
      platform: 'feishu',
      name: 'Looper Real Turn Feishu',
      enabled: true,
      transport: 'feishu_ws',
      config: normalizeChannelConfig('feishu', {
        domain: 'feishu',
        accessPolicy: 'allowlist',
        allowedSenders: ['ou_owner_real'],
        groupPolicy: 'mention',
      }),
      credentials: {
        appId: 'cli_looper_real',
        appSecret: ['sec', 'looper', 'real', '1234567890'].join('_'),
      },
      botIdentity: null,
      webhookSecretHash: null,
    });
    assert.ok(createdChannel.id);

    const executedDirectPrompts: string[] = [];
    const config = buildTestConfig(ctx.env, {
      CHANNEL_CREDENTIAL_ENCRYPTION_KEY: `v1:${KEK_V1}`,
      AMR_API_INTERNAL_URL: fakeAmr.baseUrl,
      OPENDESIGN_INTERNAL_API_TOKEN: INTERNAL_TOKEN,
    });

    let api: ReturnType<typeof createApiApp> | null = null;
    let worker: ReplicaProcessHandle | null = null;
    try {
      api = createApiApp({
        config,
        db: ctx.dbHandle.db,
        checkDbHealth: ctx.dbHandle.checkHealth,
        checkStorageHealth: async () => true,
        storage: STUB_STORAGE,
        queues: {} as never,
        authStore: ctx.authStore,
        authCache: new InMemoryAuthCache(),
        amrIdentity: {
          isOneTapConfigured: () => false,
          verifyAndEnrichAuthContext: async (_store: unknown, auth: unknown) => auth,
          lookupIdentity: async () => ({
            kind: 'ok',
            data: {
              user: { id: 'app-user-a-owner', oidcSub: 'oidc:app-user-a-owner', email: 'owner-a@opendesign.test' },
              workspace: {
                id: 'ext-ws-a',
                name: 'Workspace Alpha',
                role: 'owner',
                effectiveWriteAccess: 'writable',
              },
            },
          }),
        } as never,
        eventBus: ctx.eventBus,
        channelRedis: ctx.redis,
        channelFetch: nodeHttpFetch,
        channelTurnJobPollMs: 40,
        channelRunner: {
          runTurn: async (_owner, input) => {
            executedDirectPrompts.push(input.text);
            return {
              chatId: 'sa-real-worker-turn-1',
              state: 'idle',
              assistantText: 'Direct turn completed by API consumer!',
              artifacts: [],
              approvals: [],
            };
          },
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
        disableWelcomeBootstrap: true,
      });
      worker = ctx.env.spawnReplica({
        name: 'worker-looper-real',
        scriptPath: WORKER_CHANNELS_SCRIPT,
        env: {
          NODE_ENV: 'production',
          PORT: '0',
          WORKER_ROLE: 'channels',
          AUTH_MODE: 'oidc',
          DATABASE_URL: ctx.env.databaseUrl,
          REDIS_URL: ctx.env.redisUrl,
          CHANNEL_CREDENTIAL_ENCRYPTION_KEY: `v1:${KEK_V1}`,
          AMR_API_INTERNAL_URL: fakeAmr.baseUrl,
          OPENDESIGN_INTERNAL_API_TOKEN: INTERNAL_TOKEN,
          CHANNELS_WORKER_INSTANCE_ID: 'worker-looper-real',
          CHANNELS_RECONCILE_INTERVAL_MS: '300',
          CHANNELS_LEASE_TTL_MS: '5000',
          CHANNELS_LEASE_RENEW_MS: '1500',
          CHANNELS_CALLBACK_POLL_MS: '100',
          CHANNELS_PLATFORM_API_OVERRIDES: JSON.stringify({
            [FEISHU_OPEN_ORIGIN]: feishuSim.httpBaseUrl,
          }),
        },
      });

      await worker.waitForEvent((e) => e.event === 'worker_channels_ready', 15_000);
      await feishuSim.waitForWsConnection(10_000);

      // Flow A: Group @mention message -> worker-channels -> Redis og:turnjob:* -> API consumer -> callback -> Feishu
      const groupPush = feishuSim.pushMessageEvent({
        chatId: 'oc_real_group_1',
        senderOpenId: 'ou_owner_real',
        text: 'Build a neon arcade racer',
        chatType: 'group',
        mentionBot: true,
      });
      await feishuSim.waitForAck(groupPush.seqId, 10_000);

      await waitUntil(
        () => feishuSim.getApiCalls().some((call) => JSON.stringify(call.body).includes('Direct turn completed by API consumer!')),
        15_000,
        150,
        'direct turn final reply delivered to Feishu simulator',
      );
      assert.ok(
        executedDirectPrompts.some((p) => p.includes('Build a neon arcade racer')),
        `Expected API consumer to execute direct prompt, saw: ${JSON.stringify(executedDirectPrompts)}`,
      );

      // Flow B: Owner DM -> worker-channels PG-backed Odi -> Fake AMR Gateway -> Feishu
      const dmPush = feishuSim.pushMessageEvent({
        chatId: 'oc_real_owner_dm_1',
        senderOpenId: 'ou_owner_real',
        text: 'Hey Odi, summarize my workspace status',
        chatType: 'p2p',
      });
      await feishuSim.waitForAck(dmPush.seqId, 10_000);

      await waitUntil(
        () => feishuSim.getApiCalls().some((call) => JSON.stringify(call.body).includes('Odi DM reply from worker-channels via Fake AMR!')),
        15_000,
        150,
        'Odi DM final reply delivered to Feishu simulator',
      );
      assert.equal(fakeAmr.getState().headerViolations.length, 0);
    } finally {
      if (worker) {
        await worker.sendSigterm(10_000).catch(() => worker!.kill());
      }
      if (api) {
        await api.services.closeChannelsOdi();
        api.unregisterShelfBridge();
        await api.cloudTracking.shutdown({ timeoutMs: 500 });
      }
      await feishuSim.close();
      await fakeAmr.close();
    }
  });
});
