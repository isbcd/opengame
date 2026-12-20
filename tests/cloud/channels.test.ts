import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Hono, type MiddlewareHandler } from 'hono';
import { ChannelCredentialCipher } from '../../src/channels/crypto.ts';
import { createChannelGatewayManager } from '../../src/channels/gateway-manager.ts';
import { createChannelRouter } from '../../src/channels/router.ts';
import { createChannelRoutes } from '../../src/channels/routes.ts';
import { createChannelService } from '../../src/channels/service.ts';
import { createLocalChannelStore } from '../../src/channels/stores/local-store.ts';
import { createLocalChannelCoordinator, createRedisChannelCoordinator, type ChannelRedisLike } from '../../src/channels/stores/redis-coord.ts';
import type { AuthEnv } from '../../src/auth/middleware.ts';
import type { AuthContext } from '../../src/contracts/auth.ts';

function createMockRedis(): ChannelRedisLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    async set(key: string, value: string, _expiryMode: 'PX' | 'EX', _time: number, setMode?: 'NX') {
      if (setMode === 'NX' && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    },
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async del(key: string) {
      return store.delete(key) ? 1 : 0;
    },
    async eval(script: string, _numKeys: number, ...args: (string | number)[]) {
      const key = String(args[0]);
      const expected = String(args[1]);
      if (script.includes('DEL')) {
        if (store.get(key) === expected) {
          store.delete(key);
          return 1;
        }
        return 0;
      }
      return store.get(key) === expected ? 1 : 0;
    },
  };
}

function buildTestApp(dir: string) {
  const cipher = new ChannelCredentialCipher({
    AUTH_MODE: 'dev',
    ALLOW_INSECURE_DEV_AUTH: true,
    NODE_ENV: 'test',
  });
  const store = createLocalChannelStore(dir, cipher);
  const coordinator = createLocalChannelCoordinator();
  const router = createChannelRouter({
    store,
    coordinator,
    runner: {
      runTurn: async (_owner, input) => ({
        chatId: input.chatId ?? 'sim_chat_1',
        state: 'idle',
        assistantText: `Simulated reply for: ${input.text}`,
        artifacts: [{ id: 'a1', kind: 'design-project', projectId: 'des_1', title: 'Landing Page' }],
        approvals: [],
      }),
      stopTurn: async () => {},
      answerApproval: async (_owner, chatId) => ({ chatId, state: 'idle', assistantText: 'ok', artifacts: [], approvals: [] }),
      getChat: async (_owner, chatId) => ({ chatId, state: 'idle', assistantText: 'ok', artifacts: [], approvals: [] }),
    },
    publicOrigin: 'https://app.example.com',
  });
  const gateway = createChannelGatewayManager({
    store,
    coordinator,
    router,
    fetchImpl: async (url) => {
      const s = String(url);
      if (s.includes('get_bot_qrcode')) {
        return new Response(JSON.stringify({ qrcode: 'qr_test', qrcode_img_content: 'https://weixin.qq.com/x/test' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (s.includes('get_qrcode_status')) {
        return new Response(JSON.stringify({ status: 'confirmed', bot_token: 'ilink_secret_tok', ilink_bot_id: 'ib_test', ilink_user_id: 'iu_test' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    },
  });
  const service = createChannelService({ store, coordinator, router, gateway, publicOrigin: 'https://app.example.com' });

  const testAuth: MiddlewareHandler<AuthEnv> = async (c, next) => {
    const mode = c.req.header('x-test-auth');
    if (!mode || mode === 'anon') {
      return c.json({ code: 'UNAUTHORIZED', error: 'Sign in required' }, 401);
    }
    const base: AuthContext = {
      workspaceId: '00000000-0000-4000-8000-000000000001',
      userId: mode === 'other-user' ? '00000000-0000-4000-8000-000000000099' : '00000000-0000-4000-8000-000000000002',
      role: mode === 'viewer' ? 'viewer' : 'owner',
      scopes: mode === 'viewer' ? ['projects:read'] : ['projects:read', 'projects:write', 'mcp:tools'],
      authMode: 'dev',
      authMethod: 'session_cookie',
      entry: 'web',
      effectiveWriteAccess: mode === 'readonly' ? 'read_only' : 'writable',
    };
    c.set('auth', base);
    await next();
  };

  const app = new Hono<AuthEnv>();
  app.route('/cloud-api/channels', createChannelRoutes({ service, auth: testAuth }));
  return { app, gateway };
}

describe('Cloud Channels HTTP API & security boundaries', () => {
  it('enforces 401 unauth, 403 viewer/readonly, 404 cross-user isolation, and never leaks secrets', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'om-ch-cloud-'));
    const { app, gateway } = buildTestApp(dir);
    try {
      // Unauthenticated -> 401
      const unauth = await app.request('/cloud-api/channels');
      assert.equal(unauth.status, 401);

      // Viewer write -> 403
      const viewerWrite = await app.request('/cloud-api/channels', {
        method: 'POST',
        headers: { 'x-test-auth': 'viewer', 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'telegram', credentials: { botToken: '123:SUPERSECRET' } }),
      });
      assert.equal(viewerWrite.status, 403);

      // Read-only workspace write -> 403
      const roWrite = await app.request('/cloud-api/channels', {
        method: 'POST',
        headers: { 'x-test-auth': 'readonly', 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'telegram', credentials: { botToken: '123:SUPERSECRET' } }),
      });
      assert.equal(roWrite.status, 403);

      // Owner creates Slack webhook channel
      const createRes = await app.request('/cloud-api/channels', {
        method: 'POST',
        headers: { 'x-test-auth': 'owner', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          platform: 'slack',
          name: 'Team Slack',
          transport: 'webhook',
          credentials: { botToken: 'xoxb-real-secret-9999', signingSecret: 'slack_sign_secret_abc' },
        }),
      });
      assert.equal(createRes.status, 201);
      const rawCreate = await createRes.text();
      assert.equal(rawCreate.includes('xoxb-real-secret-9999'), false);
      assert.equal(rawCreate.includes('slack_sign_secret_abc'), false);
      const created = JSON.parse(rawCreate) as { channel: { id: string; credentials: { hints: Record<string, string> } } };
      assert.equal(created.channel.credentials.hints.botToken, '••••9999');

      // Cross-user read -> 404
      const otherRead = await app.request(`/cloud-api/channels/${created.channel.id}`, {
        headers: { 'x-test-auth': 'other-user' },
      });
      assert.equal(otherRead.status, 404);

      // Public webhook rejects invalid signature with 401
      const badHook = await app.request(`/cloud-api/channels/webhook/${created.channel.id}`, {
        method: 'POST',
        headers: { 'x-slack-request-timestamp': String(Math.floor(Date.now() / 1000)), 'x-slack-signature': 'v0=bad' },
        body: JSON.stringify({ type: 'url_verification', challenge: 'nope' }),
      });
      assert.equal(badHook.status, 401);

      // Public webhook accepts valid signed Slack url_verification
      const ts = String(Math.floor(Date.now() / 1000));
      const body = JSON.stringify({ type: 'url_verification', challenge: 'good_chal' });
      const sig = `v0=${createHmac('sha256', 'slack_sign_secret_abc').update(`v0:${ts}:${body}`).digest('hex')}`;
      const goodHook = await app.request(`/cloud-api/channels/webhook/${created.channel.id}`, {
        method: 'POST',
        headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': sig },
        body,
      });
      assert.equal(goodHook.status, 200);
      assert.deepEqual(await goodHook.json(), { challenge: 'good_chal' });

      // Simulate dry-run prompt is strictly side-effect free (does not invoke runner.runTurn)
      const simRes = await app.request(`/cloud-api/channels/${created.channel.id}/simulate`, {
        method: 'POST',
        headers: { 'x-test-auth': 'owner', 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Build a landing page' }),
      });
      assert.equal(simRes.status, 200);
      const simJson = (await simRes.json()) as { handled: boolean; replies: Array<{ text: string }> };
      assert.equal(simJson.handled, true);
      assert.match(simJson.replies[0]!.text, /\[Dry Run\]/);
      assert.match(simJson.replies[0]!.text, /Build a landing page/);

      // WeChat QR start -> poll -> auto-creates channel without leaking bot_token
      const qrStart = await app.request('/cloud-api/channels/wechat/qr', {
        method: 'POST',
        headers: { 'x-test-auth': 'owner', 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(qrStart.status, 201);
      const { session: qr } = (await qrStart.json()) as { session: { sessionId: string; qrcodeSvg: string } };
      assert.ok(qr.qrcodeSvg.includes('<svg'));

      const qrPoll = await app.request(`/cloud-api/channels/wechat/qr/${qr.sessionId}`, {
        headers: { 'x-test-auth': 'owner' },
      });
      assert.equal(qrPoll.status, 200);
      const pollText = await qrPoll.text();
      assert.equal(pollText.includes('ilink_secret_tok'), false);
      const pollJson = JSON.parse(pollText) as { session: { status: string; channelId?: string } };
      assert.equal(pollJson.session.status, 'confirmed');
      assert.ok(pollJson.session.channelId);
    } finally {
      await gateway.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects non-webhook and unverified channels at public webhook ingress, isolates approved pairing collaborators, and blocks iLink SSRF', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'om-ch-sec-'));
    const cipher = new ChannelCredentialCipher({
      AUTH_MODE: 'dev',
      ALLOW_INSECURE_DEV_AUTH: true,
      NODE_ENV: 'test',
    });
    const store = createLocalChannelStore(dir, cipher);
    const coordinator = createLocalChannelCoordinator();
    let personalAgentCalls = 0;
    let runnerCalls = 0;
    const router = createChannelRouter({
      store,
      coordinator,
      runner: {
        runTurn: async (_owner, input) => {
          runnerCalls += 1;
          return { chatId: input.chatId ?? 'iso_1', state: 'idle', assistantText: 'isolated ok', artifacts: [], approvals: [] };
        },
        stopTurn: async () => {},
        answerApproval: async (_owner, chatId) => ({ chatId, state: 'idle', assistantText: 'ok', artifacts: [], approvals: [] }),
        getChat: async () => null,
      },
      personalAgent: {
        handleChannelTurn: async (_owner, input) => {
          personalAgentCalls += 1;
          return {
            title: 'Odi',
            text: input.dryRun ? '[Dry Run] preview' : 'real',
            links: [],
            actions: [],
          };
        },
      },
      publicOrigin: 'https://app.example.com',
    });
    let fetchCalls = 0;
    const gateway = createChannelGatewayManager({
      store,
      coordinator,
      router,
      fetchImpl: async (url) => {
        fetchCalls += 1;
        const s = String(url);
        if (s.includes('get_bot_qrcode')) {
          return new Response(JSON.stringify({ qrcode: 'qr_evil', qrcode_img_content: 'https://weixin.qq.com/x/evil' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({
          status: 'confirmed',
          bot_token: 'tok',
          ilink_bot_id: 'ib',
          ilink_user_id: 'iu',
          baseurl: 'http://169.254.169.254/latest/meta-data',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });
    const service = createChannelService({ store, coordinator, router, gateway, publicOrigin: 'https://app.example.com' });
    const owner = { workspaceId: '00000000-0000-4000-8000-000000000001', ownerId: '00000000-0000-4000-8000-000000000002' };
    try {
      // 1. WebSocket Feishu and polling Telegram rejected at public webhook ingress (400)
      const feishuWs = await service.create(owner, {
        platform: 'feishu',
        transport: 'websocket',
        credentials: { appId: 'cli_a', appSecret: 'sec_a' },
      });
      assert.equal((await service.handleWebhook(feishuWs.channel.id, { method: 'POST', headers: {}, query: {}, rawBody: '{}' })).status, 400);

      const tgPoll = await service.create(owner, {
        platform: 'telegram',
        transport: 'polling',
        credentials: { botToken: '123:abc' },
      });
      assert.equal((await service.handleWebhook(tgPoll.channel.id, { method: 'POST', headers: {}, query: {}, rawBody: '{}' })).status, 400);

      // 2. Webhook-mode Feishu & Telegram without verification credentials fail closed (401)
      const feishuHook = await service.create(owner, {
        platform: 'feishu',
        transport: 'webhook',
        credentials: { appId: 'cli_a', appSecret: 'sec_a' },
      });
      assert.equal((await service.handleWebhook(feishuHook.channel.id, { method: 'POST', headers: {}, query: {}, rawBody: '{}' })).status, 401);

      const tgHook = await service.create(owner, {
        platform: 'telegram',
        transport: 'webhook',
        credentials: { botToken: '123:abc' },
      });
      assert.equal((await service.handleWebhook(tgHook.channel.id, { method: 'POST', headers: {}, query: {}, rawBody: '{}' })).status, 401);

      // 3. Approved pairing request adds sender to collaboratorSenders so they do NOT hit owner Personal Agent
      const pairing = await store.createPairing({
        channelId: feishuWs.channel.id,
        kind: 'pairing_request',
        code: 'PAIR1234',
        externalSenderId: 'collab_user_1',
        role: 'collaborator',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const decided = await service.decidePairing(owner, feishuWs.channel.id, pairing.id, true);
      assert.ok(decided.channel.config.allowedSenders.includes('collab_user_1'));
      assert.ok((decided.channel.config.collaboratorSenders ?? []).includes('collab_user_1'));
      const freshCh = (await store.getByOwner(owner, feishuWs.channel.id))!;
      await router.handleInbound(freshCh, {
        channelId: freshCh.id,
        platform: 'feishu',
        eventId: 'ev_collab_1',
        chatId: 'dm_collab_1',
        threadKey: 'dm_collab_1',
        senderId: 'collab_user_1',
        chatType: 'dm',
        isMentioned: true,
        text: 'hello from collaborator',
      });
      assert.equal(personalAgentCalls, 0);
      assert.equal(runnerCalls, 1);

      // 4. SSRF blocked on WeChat QR baseUrl, channel config ilinkBaseUrl, and QR-returned baseurl
      for (const bad of ['http://127.0.0.1:8080', 'http://169.254.169.254/latest/meta-data/', 'https://evil.example.com']) {
        await assert.rejects(() => service.startWechatQr(owner, { baseUrl: bad }), /WeChat iLink base URL/);
        await assert.rejects(() => service.create(owner, { platform: 'wechat', config: { wechatMode: 'ilink', ilinkBaseUrl: bad } }), /WeChat iLink base URL/);
      }
      assert.equal(fetchCalls, 0);

      const qr = await service.startWechatQr(owner);
      await assert.rejects(() => service.pollWechatQr(owner, qr.sessionId), /WeChat iLink base URL/);
    } finally {
      await gateway.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('shares WeChat QR sessions across replicas via coordinator and releases lease before reconcile restart', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'om-ch-redis-'));
    const cipher = new ChannelCredentialCipher({
      AUTH_MODE: 'dev',
      ALLOW_INSECURE_DEV_AUTH: true,
      NODE_ENV: 'test',
    });
    const store = createLocalChannelStore(dir, cipher);
    const redis = createMockRedis();
    const busListeners = new Set<(payload: unknown) => void>();
    const eventBus = {
      publish: async (_ch: string, payload: unknown) => { for (const fn of busListeners) fn(payload); },
      subscribe: async (_ch: string, fn: (payload: unknown) => void) => {
        busListeners.add(fn);
        return async () => { busListeners.delete(fn); };
      },
    };
    const coordA = createRedisChannelCoordinator(redis, eventBus, 'replica-A');
    const coordB = createRedisChannelCoordinator(redis, eventBus, 'replica-B');
    const router = createChannelRouter({
      store,
      coordinator: coordA,
      runner: {
        runTurn: async (_owner, input) => ({ chatId: input.chatId ?? 'c1', state: 'idle', assistantText: 'ok', artifacts: [], approvals: [] }),
        stopTurn: async () => {},
        answerApproval: async (_owner, chatId) => ({ chatId, state: 'idle', assistantText: 'ok', artifacts: [], approvals: [] }),
        getChat: async () => null,
      },
      publicOrigin: 'https://app.example.com',
    });
    const mockFetch: typeof fetch = async (url) => {
      const s = String(url);
      if (s.includes('get_bot_qrcode')) {
        return new Response(JSON.stringify({ qrcode: 'qr_multi', qrcode_img_content: 'https://weixin.qq.com/x/multi' }), { status: 200 });
      }
      if (s.includes('get_qrcode_status')) {
        return new Response(JSON.stringify({ status: 'confirmed', bot_token: 'tok_multi', ilink_bot_id: 'ib_multi', ilink_user_id: 'iu_multi' }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };
    const gwA = createChannelGatewayManager({ store, coordinator: coordA, router, fetchImpl: mockFetch });
    const gwB = createChannelGatewayManager({ store, coordinator: coordB, router, fetchImpl: mockFetch });
    const owner = { workspaceId: '00000000-0000-4000-8000-000000000001', ownerId: '00000000-0000-4000-8000-000000000002' };
    try {
      // Multi-replica QR start on A, poll on B
      const started = await gwA.startWechatQrSession(owner);
      const polled = await gwB.pollWechatQrSession(owner, started.sessionId);
      assert.equal(polled.session.status, 'confirmed');
      assert.equal(polled.confirmed?.botToken, 'tok_multi');

      // Reconcile releases lease before re-acquiring under strict SET NX Redis
      let acquired = 0;
      let released = 0;
      const strictCoord: typeof coordA = {
        ...coordA,
        acquireLease: async (id, ttl) => {
          const ok = await coordA.acquireLease(id, ttl);
          if (ok) acquired += 1;
          return ok;
        },
        releaseLease: async (id) => {
          released += 1;
          await coordA.releaseLease(id);
        },
      };
      const gwLease = createChannelGatewayManager({ store, coordinator: strictCoord, router, fetchImpl: mockFetch });
      const ch = await store.create({
        id: '11111111-1111-4111-8111-111111111111',
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        platform: 'telegram',
        name: 'TG',
        enabled: true,
        transport: 'polling',
        config: { accessPolicy: 'pairing', allowedSenders: [], groupRequireMention: true, paidGenerationPolicy: 'auto', allowWebDeploy: true, requireDeployApproval: false },
        credentials: { botToken: '123:bad' },
        webhookSecretHash: null,
        botIdentity: null,
      });
      await gwLease.reconcile();
      assert.equal(gwLease.activeCount(), 1);
      assert.equal(acquired, 1);

      await store.update(owner, ch.id, { credentials: { botToken: '456:updated' } });
      await gwLease.reconcile();
      assert.equal(released >= 1, true);
      assert.equal(acquired, 2);
      assert.equal(gwLease.activeCount(), 1);
      await gwLease.close();
    } finally {
      await gwA.close();
      await gwB.close();
      await new Promise((r) => setTimeout(r, 30));
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
    }
  });
});
