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
import { createLocalChannelCoordinator } from '../../src/channels/stores/redis-coord.ts';
import type { AuthEnv } from '../../src/auth/middleware.ts';
import type { AuthContext } from '../../src/contracts/auth.ts';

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

      // Simulate dry-run prompt through Super Agent
      const simRes = await app.request(`/cloud-api/channels/${created.channel.id}/simulate`, {
        method: 'POST',
        headers: { 'x-test-auth': 'owner', 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Build a landing page' }),
      });
      assert.equal(simRes.status, 200);
      const simJson = (await simRes.json()) as { handled: boolean; replies: Array<{ text: string }> };
      assert.equal(simJson.handled, true);
      assert.match(simJson.replies[0]!.text, /Simulated reply for: Build a landing page/);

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
});
