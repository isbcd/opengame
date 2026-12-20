import assert from 'node:assert/strict';
import { createCipheriv, createHash, createHmac, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { chunkChannelText, normalizeChannelConfig } from '../shared/channels.ts';
import { discordAdapter, stripDiscordMentions } from '../src/channels/adapters/discord.ts';
import { clearFeishuTokenCache, feishuAdapter, stripFeishuMentions } from '../src/channels/adapters/feishu.ts';
import { clearQqTokenCache, qqAdapter } from '../src/channels/adapters/qq.ts';
import { slackAdapter } from '../src/channels/adapters/slack.ts';
import { telegramAdapter } from '../src/channels/adapters/telegram.ts';
import { pollWechatIlinkQr, randomWechatUinHeader, startWechatIlinkQr, wechatAdapter } from '../src/channels/adapters/wechat.ts';
import {
  decodePbbp2Frame,
  encodePbbp2Frame,
  getPbbp2Header,
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
} from '../src/channels/codecs/feishu-pbbp2.ts';
import {
  ChannelCredentialCipher,
  decryptFeishuPayload,
  decryptWecomPayload,
  maskChannelCredentials,
  qqEd25519PrivateKey,
  signQqWebhookChallenge,
  verifyDiscordEd25519,
  verifyFeishuSignature,
  verifyQqEd25519,
  verifySlackSignature,
  verifyWecomSignature,
} from '../src/channels/crypto.ts';
import { createChannelRouter } from '../src/channels/router.ts';
import { createLocalChannelStore } from '../src/channels/stores/local-store.ts';
import { createLocalChannelCoordinator } from '../src/channels/stores/redis-coord.ts';
import type {
  ChannelAdapter,
  ChannelSuperAgentRunner,
  DecryptedChannel,
  InboundChannelEvent,
  OutboundChannelMessage,
} from '../src/channels/types.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeChannel(platform: DecryptedChannel['platform'], overrides: Partial<DecryptedChannel> = {}): DecryptedChannel {
  const now = new Date().toISOString();
  return {
    id: '11111111-1111-4111-8111-111111111111',
    workspaceId: '00000000-0000-4000-8000-000000000001',
    ownerId: '00000000-0000-4000-8000-000000000002',
    platform,
    name: `${platform}-bot`,
    enabled: true,
    transport: platform === 'telegram' || platform === 'wechat' ? 'polling' : platform === 'slack' ? 'socket' : 'websocket',
    config: normalizeChannelConfig(platform),
    credentialsKeyVersion: 1,
    credentialsEncrypted: '',
    webhookSecretHash: null,
    botIdentity: null,
    status: 'connected',
    lastError: null,
    lastConnectedAt: now,
    lastEventAt: null,
    createdAt: now,
    updatedAt: now,
    credentials: {},
    ...overrides,
  };
}

function encryptWecomHelper(encodingAesKey: string, xml: string, corpId: string): string {
  const key = Buffer.from(`${encodingAesKey}=`, 'base64');
  const iv = key.subarray(0, 16);
  const random16 = randomBytes(16);
  const msgBuf = Buffer.from(xml, 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const corpBuf = Buffer.from(corpId, 'utf8');
  const raw = Buffer.concat([random16, lenBuf, msgBuf, corpBuf]);
  const padLen = 32 - (raw.length % 32);
  const padded = Buffer.concat([raw, Buffer.alloc(padLen, padLen)]);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
}

describe('shared chunkChannelText', () => {
  it('splits long text cleanly without breaking URLs', () => {
    const longText = [
      'First paragraph with enough content to fill up part of the window cleanly.',
      'Second paragraph mentioning https://preview.example.com/share/game/abc-123/index.html right here.',
      'Third paragraph concluding the generated summary.',
    ].join('\n\n');
    const chunks = chunkChannelText(longText, 120);
    assert.ok(chunks.length >= 2);
    assert.ok(chunks.every((c) => c.length <= 120));
    assert.ok(chunks.some((c) => c.includes('https://preview.example.com/share/game/abc-123/index.html')));
  });
});

describe('Channel credential encryption & masking', () => {
  it('seals/opens credentials with AAD binding and masks secrets', () => {
    const cipher = new ChannelCredentialCipher({
      AUTH_MODE: 'dev',
      ALLOW_INSECURE_DEV_AUTH: true,
      NODE_ENV: 'test',
    });
    const scope = { workspaceId: 'ws-1', ownerId: 'u-1', channelId: 'c-1' };
    const sealed = cipher.seal(scope, { appId: 'cli_123', botToken: 'xoxb-secret-token-9876' });
    assert.equal(sealed.encrypted.includes('xoxb-secret-token-9876'), false);
    const opened = cipher.open(scope, sealed);
    assert.equal(opened.appId, 'cli_123');
    assert.equal(opened.botToken, 'xoxb-secret-token-9876');
    assert.throws(() => cipher.open({ ...scope, ownerId: 'u-other' }, sealed));

    const masked = maskChannelCredentials(opened);
    assert.equal(masked.hints.appId, 'cli_123');
    assert.equal(masked.hints.botToken, '••••9876');
  });
});

describe('Feishu adapter & pbbp2 codec', () => {
  it('round-trips pbbp2 CONTROL and DATA frames', () => {
    const ping = encodePbbp2Frame({
      seqId: 1n,
      logId: 42n,
      service: 1001,
      method: PBBP2_METHOD_CONTROL,
      headers: [{ key: 'type', value: 'ping' }],
    });
    const decodedPing = decodePbbp2Frame(ping);
    assert.equal(decodedPing.seqId, 1n);
    assert.equal(decodedPing.logId, 42n);
    assert.equal(decodedPing.service, 1001);
    assert.equal(decodedPing.method, PBBP2_METHOD_CONTROL);
    assert.equal(getPbbp2Header(decodedPing, 'type'), 'ping');

    const payload = Buffer.from(JSON.stringify({ header: { event_type: 'im.message.receive_v1' } }), 'utf8');
    const dataFrame = encodePbbp2Frame({
      seqId: 99n,
      logId: 100n,
      service: 1001,
      method: PBBP2_METHOD_DATA,
      headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'msg-1' }],
      payloadType: 'json',
      payload,
    });
    const decodedData = decodePbbp2Frame(dataFrame);
    assert.equal(decodedData.method, PBBP2_METHOD_DATA);
    assert.equal(getPbbp2Header(decodedData, 'message_id'), 'msg-1');
    assert.deepEqual(JSON.parse(Buffer.from(decodedData.payload!).toString('utf8')), {
      header: { event_type: 'im.message.receive_v1' },
    });
  });

  it('verifies Feishu signature, decrypts AES-256-CBC, handles url_verification, and sends card', async () => {
    clearFeishuTokenCache();
    const encryptKey = 'my-feishu-encrypt-key';
    const rawBody = JSON.stringify({ type: 'url_verification', token: 'vtok', challenge: 'chal_123' });
    const sig = createHash('sha256').update(`1700000000nonce${encryptKey}${rawBody}`).digest('hex');
    assert.equal(verifyFeishuSignature(encryptKey, '1700000000', 'nonce', rawBody, sig), true);
    assert.equal(verifyFeishuSignature(encryptKey, '1700000000', 'nonce', rawBody, 'bad'), false);

    // AES-CBC round-trip
    const key = createHash('sha256').update(encryptKey, 'utf8').digest();
    const iv = randomBytes(16);
    const cipher = createCipheriv('aes-256-cbc', key, iv);
    const enc = Buffer.concat([iv, cipher.update(rawBody, 'utf8'), cipher.final()]).toString('base64');
    assert.equal(decryptFeishuPayload(encryptKey, enc), rawBody);
    assert.equal(stripFeishuMentions('@_user_1 hello @_user_2 world'), 'hello world');

    const ch = makeChannel('feishu', {
      credentials: { appId: 'cli_test', appSecret: 'sec_test', verificationToken: 'vtok', encryptKey },
    });
    const webhookRes = await feishuAdapter.handleWebhook!(ch, {
      method: 'POST',
      headers: { 'x-lark-request-timestamp': '1700000000', 'x-lark-request-nonce': 'nonce', 'x-lark-signature': sig },
      query: {},
      rawBody,
    }, { onInbound: async () => {} });
    assert.equal(webhookRes.status, 200);
    assert.deepEqual(JSON.parse(webhookRes.body), { challenge: 'chal_123' });

    const seen: string[] = [];
    const mockFetch: typeof fetch = async (url, init) => {
      seen.push(String(url));
      if (String(url).includes('tenant_access_token')) return jsonResponse({ code: 0, tenant_access_token: 'tok', expire: 7200 });
      if (String(url).includes('/bot/v3/info')) return jsonResponse({ code: 0, bot: { app_name: 'OG Bot', open_id: 'ou_bot' } });
      if (String(url).includes('/im/v1/messages')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        assert.equal(body.msg_type, 'interactive');
        return jsonResponse({ code: 0, data: { message_id: 'om_1' } });
      }
      return jsonResponse({}, 404);
    };
    const testRes = await feishuAdapter.testConnection(ch, mockFetch);
    assert.equal(testRes.ok, true);
    assert.equal(testRes.botIdentity?.botName, 'OG Bot');
    const sendRes = await feishuAdapter.sendMessage(ch, {
      chatId: 'oc_1',
      title: 'Deployed',
      text: 'Ready!',
      links: [{ label: 'Open', url: 'https://example.com' }],
    }, mockFetch);
    assert.equal(sendRes.messageId, 'om_1');
    assert.ok(seen.length >= 3);
  });
});

describe('Discord adapter', () => {
  it('verifies Ed25519 signatures, answers PING/slash webhooks, and tests bot token', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubDer = publicKey.export({ type: 'spki', format: 'der' });
    const rawPubHex = pubDer.subarray(pubDer.length - 32).toString('hex');
    const ts = '1700000000';
    const pingBody = JSON.stringify({ type: 1 });
    const sigHex = cryptoSign(null, Buffer.from(`${ts}${pingBody}`), privateKey).toString('hex');
    assert.equal(verifyDiscordEd25519(rawPubHex, ts, pingBody, sigHex), true);
    assert.equal(verifyDiscordEd25519(rawPubHex, ts, pingBody, '00'.repeat(64)), false);
    assert.equal(stripDiscordMentions('<@!12345> /help', '12345'), '/help');

    const ch = makeChannel('discord', { credentials: { botToken: 'disc_tok', publicKey: rawPubHex, applicationId: '123' } });
    const pingRes = await discordAdapter.handleWebhook!(ch, {
      method: 'POST',
      headers: { 'x-signature-ed25519': sigHex, 'x-signature-timestamp': ts },
      query: {},
      rawBody: pingBody,
    }, { onInbound: async () => {} });
    assert.equal(pingRes.status, 200);
    assert.deepEqual(JSON.parse(pingRes.body), { type: 1 });

    const slashBody = JSON.stringify({
      type: 2, id: 'int-1', application_id: '123', channel_id: 'ch-9', token: 'itok',
      user: { id: 'u-1', username: 'alice' },
      data: { name: 'deploy', options: [{ value: 'game' }] },
    });
    const slashSig = cryptoSign(null, Buffer.from(`${ts}${slashBody}`), privateKey).toString('hex');
    const captured: InboundChannelEvent[] = [];
    const slashRes = await discordAdapter.handleWebhook!(ch, {
      method: 'POST',
      headers: { 'x-signature-ed25519': slashSig, 'x-signature-timestamp': ts },
      query: {},
      rawBody: slashBody,
    }, { onInbound: async (evt) => { captured.push(evt); } });
    assert.equal(slashRes.status, 200);
    assert.deepEqual(JSON.parse(slashRes.body), { type: 5 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(captured[0]?.text, '/deploy game');

    const mockFetch: typeof fetch = async (url) => {
      if (String(url).endsWith('/users/@me')) return jsonResponse({ id: '999', username: 'superagent' });
      return jsonResponse({ id: 'msg-1' });
    };
    const testRes = await discordAdapter.testConnection(ch, mockFetch);
    assert.equal(testRes.ok, true);
    assert.equal(testRes.botIdentity?.botUsername, 'superagent');
  });
});

describe('WeChat adapter (iLink QR + WeCom)', () => {
  it('generates SVG QR, polls confirmed status, sends context_token reply, and decrypts WeCom', async () => {
    const uin = Buffer.from(randomWechatUinHeader(), 'base64').toString('utf8');
    assert.match(uin, /^\d+$/);

    const mockFetch: typeof fetch = async (url, init) => {
      const s = String(url);
      if (s.includes('get_bot_qrcode')) {
        return jsonResponse({ qrcode: 'qr_1', qrcode_img_content: 'https://weixin.qq.com/x/demo' });
      }
      if (s.includes('get_qrcode_status')) {
        return jsonResponse({ status: 'confirmed', bot_token: 'bt_1', ilink_bot_id: 'ib_1', ilink_user_id: 'iu_1' });
      }
      if (s.includes('sendmessage')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        assert.equal(body.context_token, 'ctx_tok');
        assert.equal(body.to_user_id, 'iu_1');
        return jsonResponse({ ret: 0 });
      }
      return jsonResponse({ ret: 0 });
    };
    const qr = await startWechatIlinkQr('https://ilinkai.weixin.qq.com', mockFetch);
    assert.ok(qr.qrcodeSvg.includes('<svg'));
    const polled = await pollWechatIlinkQr(qr.qrcode, 'https://ilinkai.weixin.qq.com', mockFetch);
    assert.equal(polled.status, 'confirmed');
    assert.equal(polled.botToken, 'bt_1');

    const ch = makeChannel('wechat', { credentials: { ilinkBotToken: 'bt_1', ilinkBotId: 'ib_1' } });
    await wechatAdapter.sendMessage(ch, { chatId: 'iu_1', text: 'Hello!', contextMeta: { contextToken: 'ctx_tok' } }, mockFetch);

    // WeCom crypto & echostr check
    const aesKey = randomBytes(32).toString('base64').replace(/=+$/, '');
    const encrypted = encryptWecomHelper(aesKey, 'hello-wecom', 'ww123');
    assert.equal(decryptWecomPayload(aesKey, encrypted).message, 'hello-wecom');
    const wecomSig = createHash('sha1').update(['tok', '1700', 'n1', encrypted].sort().join('')).digest('hex');
    assert.equal(verifyWecomSignature('tok', '1700', 'n1', encrypted, wecomSig), true);
  });
});

describe('QQ adapter', () => {
  it('signs Op 13 webhook challenges, verifies Ed25519, caches token, and routes C2C/group replies', async () => {
    clearQqTokenCache();
    const secret = 'qq_app_secret_12345';
    const sig = signQqWebhookChallenge(secret, '1700000001', 'plain_abc');
    assert.equal(sig.length, 128);

    const ch = makeChannel('qq', { credentials: { appId: '102030', appSecret: secret } });
    const chalRes = await qqAdapter.handleWebhook!(ch, {
      method: 'POST',
      headers: {},
      query: {},
      rawBody: JSON.stringify({ op: 13, d: { plain_token: 'plain_abc', event_ts: '1700000001' } }),
    }, { onInbound: async () => {} });
    assert.equal(chalRes.status, 200);
    assert.deepEqual(JSON.parse(chalRes.body), { plain_token: 'plain_abc', signature: sig });

    // Valid Op 0 webhook signature
    const eventBody = JSON.stringify({ op: 0, t: 'C2C_MESSAGE_CREATE', d: { id: 'm1', content: 'hi', author: { user_openid: 'op1' } } });
    const eventSig = cryptoSign(null, Buffer.from(`1700000002${eventBody}`), qqEd25519PrivateKey(secret)).toString('hex');
    assert.equal(verifyQqEd25519(secret, '1700000002', eventBody, eventSig), true);
    const seen: InboundChannelEvent[] = [];
    const okRes = await qqAdapter.handleWebhook!(ch, {
      method: 'POST',
      headers: { 'x-signature-timestamp': '1700000002', 'x-signature-ed25519': eventSig },
      query: {},
      rawBody: eventBody,
    }, { onInbound: async (evt) => { seen.push(evt); } });
    assert.equal(okRes.status, 200);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(seen[0]?.senderId, 'op1');

    const sentUrls: string[] = [];
    const mockFetch: typeof fetch = async (url) => {
      sentUrls.push(String(url));
      if (String(url).includes('getAppAccessToken')) return jsonResponse({ access_token: 'qq_tok', expires_in: 7200 });
      if (String(url).endsWith('/gateway')) return jsonResponse({ url: 'wss://api.sgroup.qq.com/websocket' });
      return jsonResponse({ id: 'qq_msg_1' });
    };
    assert.equal((await qqAdapter.testConnection(ch, mockFetch)).ok, true);
    await qqAdapter.sendMessage(ch, { chatId: 'grp_1', text: 'Hi group', contextMeta: { qqScene: 'group', msgId: 'm2' } }, mockFetch);
    assert.ok(sentUrls.some((u) => u.includes('/v2/groups/grp_1/messages')));
  });
});

describe('Telegram & Slack adapters', () => {
  it('verifies Telegram webhook secret and Slack HMAC-SHA256 signatures', async () => {
    const tg = makeChannel('telegram', { credentials: { botToken: '123:ABC', webhookSecret: 'tg_sec' } });
    const badTg = await telegramAdapter.handleWebhook!(tg, {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': 'wrong' },
      query: {},
      rawBody: '{}',
    }, { onInbound: async () => {} });
    assert.equal(badTg.status, 401);

    const tgCaptured: InboundChannelEvent[] = [];
    const goodTg = await telegramAdapter.handleWebhook!(tg, {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': 'tg_sec' },
      query: {},
      rawBody: JSON.stringify({
        update_id: 77,
        message: { message_id: 1, chat: { id: 99, type: 'private' }, from: { id: 55, username: 'bob' }, text: '/help' },
      }),
    }, { onInbound: async (evt) => { tgCaptured.push(evt); } });
    assert.equal(goodTg.status, 200);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(tgCaptured[0]?.text, '/help');

    // Slack HMAC + replay guard
    const slackSecret = 'slack_signing_secret';
    const nowSec = String(Math.floor(Date.now() / 1000));
    const chalBody = JSON.stringify({ type: 'url_verification', challenge: 'sl_chal' });
    const validSig = `v0=${createHmac('sha256', slackSecret).update(`v0:${nowSec}:${chalBody}`).digest('hex')}`;
    assert.equal(verifySlackSignature(slackSecret, nowSec, chalBody, validSig), true);
    assert.equal(verifySlackSignature(slackSecret, String(Number(nowSec) - 600), chalBody, validSig), false);

    const sl = makeChannel('slack', { credentials: { botToken: 'xoxb-1', appToken: 'xapp-1', signingSecret: slackSecret } });
    const slRes = await slackAdapter.handleWebhook!(sl, {
      method: 'POST',
      headers: { 'x-slack-request-timestamp': nowSec, 'x-slack-signature': validSig },
      query: {},
      rawBody: chalBody,
    }, { onInbound: async () => {} });
    assert.equal(slRes.status, 200);
    assert.deepEqual(JSON.parse(slRes.body), { challenge: 'sl_chal' });
  });
});

describe('ChannelRouter end-to-end flows', () => {
  it('handles pairing, /invite + /join, multi-turn session reuse, /deploy, /approve, and dedup', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'om-ch-router-'));
    try {
      const cipher = new ChannelCredentialCipher({ AUTH_MODE: 'dev', ALLOW_INSECURE_DEV_AUTH: true, NODE_ENV: 'test' });
      const store = createLocalChannelStore(dir, cipher);
      const coordinator = createLocalChannelCoordinator();
      const sent: OutboundChannelMessage[] = [];
      const mockAdapter: ChannelAdapter = {
        platform: 'telegram',
        testConnection: async () => ({ ok: true }),
        sendMessage: async (_ch, msg) => { sent.push(msg); return { messageId: `m_${sent.length}` }; },
      };

      const turnCalls: string[] = [];
      const runner: ChannelSuperAgentRunner = {
        runTurn: async (_owner, input) => {
          turnCalls.push(input.chatId ?? 'new');
          if (input.text.includes('paid')) {
            return {
              chatId: 'chat_1',
              state: 'waiting',
              assistantText: '',
              artifacts: [],
              approvals: [{ id: 'app_1', title: 'Generate 4K video', estimatedCredits: 12 }],
            };
          }
          return {
            chatId: input.chatId ?? 'chat_1',
            state: 'idle',
            assistantText: `Echo: ${input.text}`,
            artifacts: [{ id: 'a1', kind: 'game-project', projectId: 'game_9', title: 'Space Runner' }],
            approvals: [],
          };
        },
        stopTurn: async () => {},
        answerApproval: async (_owner, chatId, _id, accepted) => ({
          chatId,
          state: 'idle',
          assistantText: accepted ? 'Approved and rendered!' : 'Declined.',
          artifacts: [],
          approvals: [],
        }),
        getChat: async (_owner, chatId) => ({
          chatId,
          state: 'waiting',
          assistantText: 'Ready',
          artifacts: [{ id: 'a1', kind: 'game-project', projectId: 'game_9', title: 'Space Runner' }],
          approvals: [{ id: 'app_1', title: 'Generate 4K video', estimatedCredits: 12 }],
        }),
      };

      const router = createChannelRouter({
        store,
        coordinator,
        runner,
        deploy: {
          publishProject: async (_owner, input) => ({
            status: input.requireApproval ? 'approval_required' : 'published',
            url: input.requireApproval ? null : `https://preview.example.com/share/${input.targetKind}/${input.projectId}`,
            approvalUrl: input.requireApproval ? 'https://app.example.com/publish-approval/123' : null,
            targetKind: input.targetKind,
            projectId: input.projectId,
          }),
          stopPublication: async (_owner, input) => ({ status: 'stopped', targetKind: input.targetKind, projectId: input.projectId }),
          getPublicationStatus: async (_owner, input) => ({ status: 'published', url: 'https://preview.example.com/share/game/game_9', targetKind: input.targetKind, projectId: input.projectId }),
        },
        collaboration: {
          getWorkspaceInviteInfo: async () => ({ consoleUrl: 'https://console.example.com/team', workspaceName: 'Acme Studio' }),
        },
        publicOrigin: 'https://app.example.com',
        previewOrigin: 'https://preview.example.com',
      });

      const owner = { workspaceId: '00000000-0000-4000-8000-000000000001', ownerId: '00000000-0000-4000-8000-000000000002' };
      const ch = await store.create({
        id: '22222222-2222-4222-8222-222222222222',
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        platform: 'telegram',
        name: 'TG Bot',
        enabled: true,
        transport: 'polling',
        config: normalizeChannelConfig('telegram', { accessPolicy: 'pairing', allowedSenders: ['owner_tg'] }),
        credentials: { botToken: '123:ABC' },
        webhookSecretHash: null,
        botIdentity: null,
      });

      // 1. Unknown user gets pairing code
      const pairRes = await router.handleInbound(ch, {
        channelId: ch.id, platform: 'telegram', eventId: 'e1', chatId: 'c1', threadKey: 'c1',
        senderId: 'stranger_1', chatType: 'dm', isMentioned: true, text: 'hello',
      }, { adapter: mockAdapter });
      assert.equal(pairRes.ignoredReason, 'pairing_required');
      assert.match(sent[sent.length - 1]!.text, /pairing code/i);

      // 2. Duplicate event is ignored
      const dupRes = await router.handleInbound(ch, {
        channelId: ch.id, platform: 'telegram', eventId: 'e1', chatId: 'c1', threadKey: 'c1',
        senderId: 'stranger_1', chatType: 'dm', isMentioned: true, text: 'hello',
      }, { adapter: mockAdapter });
      assert.equal(dupRes.ignoredReason, 'duplicate_event');

      // 3. Owner creates invite and stranger redeems /join
      const inviteRes = await router.handleInbound(ch, {
        channelId: ch.id, platform: 'telegram', eventId: 'e2', chatId: 'c0', threadKey: 'c0',
        senderId: 'owner_tg', chatType: 'dm', isMentioned: true, text: '/invite Alice',
      }, { adapter: mockAdapter });
      assert.equal(inviteRes.command, 'invite');
      const codeMatch = /\/join ([A-Z0-9]{8})/.exec(sent[sent.length - 1]!.text);
      assert.ok(codeMatch);
      const joinRes = await router.handleInbound(ch, {
        channelId: ch.id, platform: 'telegram', eventId: 'e3', chatId: 'c1', threadKey: 'c1',
        senderId: 'stranger_1', chatType: 'dm', isMentioned: true, text: `/join ${codeMatch![1]}`,
      }, { adapter: mockAdapter });
      assert.equal(joinRes.command, 'join');

      // 4. Multi-turn session reuse for the newly joined collaborator
      const freshCh = (await store.getByOwner(owner, ch.id))!;
      await router.handleInbound(freshCh, {
        channelId: ch.id, platform: 'telegram', eventId: 'e4', chatId: 'c1', threadKey: 'c1',
        senderId: 'stranger_1', chatType: 'dm', isMentioned: true, text: 'Make a space game',
      }, { adapter: mockAdapter });
      await router.handleInbound(freshCh, {
        channelId: ch.id, platform: 'telegram', eventId: 'e5', chatId: 'c1', threadKey: 'c1',
        senderId: 'stranger_1', chatType: 'dm', isMentioned: true, text: 'Make it paid video',
      }, { adapter: mockAdapter });
      assert.deepEqual(turnCalls, ['new', 'chat_1']);
      assert.equal(sent[sent.length - 1]!.actions?.[0]?.kind, 'approve');

      // 5. /approve resumes waiting turn
      await router.handleInbound(freshCh, {
        channelId: ch.id, platform: 'telegram', eventId: 'e6', chatId: 'c1', threadKey: 'c1',
        senderId: 'stranger_1', chatType: 'dm', isMentioned: true, text: '/approve',
      }, { adapter: mockAdapter });
      assert.match(sent[sent.length - 1]!.text, /Approved/);

      // 6. /deploy publishes live link
      await router.handleInbound(freshCh, {
        channelId: ch.id, platform: 'telegram', eventId: 'e7', chatId: 'c1', threadKey: 'c1',
        senderId: 'stranger_1', chatType: 'dm', isMentioned: true, text: '/deploy',
      }, { adapter: mockAdapter });
      assert.match(sent[sent.length - 1]!.text, /https:\/\/preview\.example\.com\/share\/game\/game_9/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
