import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { normalizeChannelConfig, PERSONAL_AGENT_SESSION_ID } from '../shared/channels.ts';
import {
  buildFeishuCardPayload,
  clearFeishuTokenCache,
  feishuAdapter,
  feishuBaseUrl,
  sanitizeFeishuCardMarkdown,
  shouldUseFeishuCard,
} from '../src/channels/adapters/feishu.ts';
import {
  clearWechatIlinkContextCache,
  formatWechatOutboundText,
  ILINK_CHANNEL_VERSION,
  ILINK_TYPING_TICKET_TTL_MS,
  pollWechatIlinkQr,
  sanitizeWechatMarkdown,
  setWechatIlinkNowForTests,
  startWechatIlinkQr,
  wechatAdapter,
} from '../src/channels/adapters/wechat.ts';
import { ChannelCredentialCipher } from '../src/channels/crypto.ts';
import { createChannelRouter } from '../src/channels/router.ts';
import { createLocalChannelStore } from '../src/channels/stores/local-store.ts';
import { createLocalChannelCoordinator } from '../src/channels/stores/redis-coord.ts';
import type {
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
    id: platform === 'feishu' ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222',
    workspaceId: '00000000-0000-4000-8000-000000000001',
    ownerId: '00000000-0000-4000-8000-000000000002',
    platform,
    name: platform === 'feishu' ? 'Feishu Bot' : 'WeChat Bot',
    enabled: true,
    transport: platform === 'feishu' ? 'websocket' : 'polling',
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

function encryptWecomXml(encodingAesKey: string, xml: string, corpId: string): string {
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

function wecomSign(token: string, timestamp: string, nonce: string, encrypt: string): string {
  return createHash('sha1').update([token, timestamp, nonce, encrypt].sort().join('')).digest('hex');
}

function encryptFeishuBody(encryptKey: string, body: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([iv, cipher.update(body, 'utf8'), cipher.final()]).toString('base64');
}

function feishuSign(encryptKey: string, ts: string, nonce: string, rawBody: string): string {
  return createHash('sha256').update(`${ts}${nonce}${encryptKey}${rawBody}`).digest('hex');
}

describe('Feishu / Lark Card Schema 2.0 & rich presentation', () => {
  it('builds valid Card Schema 2.0 payloads across all semantic tones with localized status tags, subtitle, images, hr, column_set behaviors, and footer', () => {
    const tones: Array<{
      tone: NonNullable<OutboundChannelMessage['cardTone']>;
      template: string;
      zhTag: string;
      enTag: string;
      tagColor: string;
    }> = [
      { tone: 'working', template: 'wathet', zhTag: '处理中', enTag: 'Working', tagColor: 'wathet' },
      { tone: 'done', template: 'green', zhTag: '已完成', enTag: 'Done', tagColor: 'green' },
      { tone: 'approval', template: 'orange', zhTag: '待确认', enTag: 'Confirm', tagColor: 'orange' },
      { tone: 'error', template: 'red', zhTag: '需处理', enTag: 'Attention', tagColor: 'red' },
      { tone: 'info', template: 'indigo', zhTag: '指南', enTag: 'Info', tagColor: 'blue' },
    ];

    for (const spec of tones) {
      const zhCard = buildFeishuCardPayload({
        chatId: 'oc_zh',
        title: '春季咖啡海报',
        subtitle: '已生成 2 项成果',
        cardTone: spec.tone,
        text: '海报已经准备好啦！',
        footer: '回复 /deploy 可一键发布公开链接',
      }) as {
        schema: string;
        config: { wide_screen_mode: boolean; update_multi: boolean; width_mode: string };
        header: {
          title: { tag: string; content: string };
          subtitle: { tag: string; content: string };
          template: string;
          text_tag_list: Array<{ tag: string; text: { tag: string; content: string }; color: string }>;
        };
        body: { direction: string; elements: Array<Record<string, unknown>> };
      };
      assert.equal(zhCard.schema, '2.0');
      assert.deepEqual(zhCard.config, { wide_screen_mode: true, update_multi: true, width_mode: 'fill' });
      assert.equal(zhCard.header.template, spec.template);
      assert.equal(zhCard.header.subtitle.content, '已生成 2 项成果');
      assert.equal(zhCard.header.text_tag_list[0]?.text.content, spec.zhTag);
      assert.equal(zhCard.header.text_tag_list[0]?.color, spec.tagColor);
      assert.equal(zhCard.body.direction, 'vertical');
      assert.equal(zhCard.body.elements.at(-1)?.tag, 'markdown');
      assert.equal(
        zhCard.body.elements.at(-1)?.content,
        "<font color='grey'>回复 /deploy 可一键发布公开链接</font>",
      );

      const enCard = buildFeishuCardPayload({
        chatId: 'oc_en',
        title: 'Launch Deck',
        cardTone: spec.tone,
        text: 'Everything is ready.',
      }) as { header: { text_tag_list: Array<{ text: { content: string } }> } };
      assert.equal(enCard.header.text_tag_list[0]?.text.content, spec.enTag);
    }

    // Verify full interactive card layout: markdown -> img -> hr -> callback column_set -> open_url column_set -> footer
    const fullCard = buildFeishuCardPayload(
      {
        chatId: 'oc_full',
        title: '等待你的确认',
        subtitle: '4K 视频渲染任务',
        statusLabel: '审批中',
        cardTone: 'approval',
        text: '预计消耗积分：12',
        actions: [
          { id: 'ap_1', label: '确认继续', kind: 'approve' },
          { id: 'ap_1', label: '取消', kind: 'reject' },
        ],
        links: [
          { label: '打开工作台', url: 'https://studio.example.com/agent/1' },
          { label: '忽略不安全链接', url: 'javascript:alert(1)' },
        ],
        footer: '确认后立即继续',
      },
      [{ imageKey: 'img_v3_preview', alt: 'preview.png' }],
    ) as {
      header: { text_tag_list: Array<{ text: { content: string } }> };
      body: { elements: Array<Record<string, unknown>> };
    };
    assert.equal(fullCard.header.text_tag_list[0]?.text.content, '审批中');
    assert.deepEqual(
      fullCard.body.elements.map((e) => e.tag),
      ['markdown', 'img', 'hr', 'column_set', 'column_set', 'markdown'],
    );
    const actionRow = fullCard.body.elements[3] as {
      columns: Array<{ elements: Array<{ type: string; behaviors: Array<{ type: string; value: Record<string, unknown> }> }> }>;
    };
    assert.equal(actionRow.columns.length, 2);
    assert.equal(actionRow.columns[0]?.elements[0]?.type, 'primary');
    assert.deepEqual(actionRow.columns[0]?.elements[0]?.behaviors, [
      { type: 'callback', value: { kind: 'approve', targetId: 'ap_1', chatId: 'oc_full' } },
    ]);
    assert.equal(actionRow.columns[1]?.elements[0]?.type, 'danger');
    assert.deepEqual(actionRow.columns[1]?.elements[0]?.behaviors, [
      { type: 'callback', value: { kind: 'reject', targetId: 'ap_1', chatId: 'oc_full' } },
    ]);
    const linkRow = fullCard.body.elements[4] as {
      columns: Array<{ elements: Array<{ type: string; behaviors: Array<{ type: string; default_url: string }> }> }>;
    };
    assert.equal(linkRow.columns.length, 1);
    assert.equal(linkRow.columns[0]?.elements[0]?.type, 'default');
    assert.equal(linkRow.columns[0]?.elements[0]?.behaviors[0]?.type, 'open_url');
    assert.equal(linkRow.columns[0]?.elements[0]?.behaviors[0]?.default_url, 'https://studio.example.com/agent/1');

    // Done card with only links promotes first link button to primary
    const doneLinksCard = buildFeishuCardPayload({
      chatId: 'oc_done',
      title: '作品已完成',
      cardTone: 'done',
      text: '点击按钮预览成品。',
      links: [
        { label: '在线预览', url: 'https://preview.example.com/demo' },
        { label: '下载源文件', url: 'https://studio.example.com/dl' },
      ],
    }) as { body: { elements: Array<Record<string, unknown>> } };
    const linkCol = doneLinksCard.body.elements[2] as {
      columns: Array<{ elements: Array<{ type: string }> }>;
    };
    assert.equal(linkCol.columns[0]?.elements[0]?.type, 'primary');
    assert.equal(linkCol.columns[1]?.elements[0]?.type, 'default');
  });

  it('auto-promotes rich Markdown replies to cards while keeping short plain greetings lightweight', () => {
    assert.equal(shouldUseFeishuCard({ chatId: 'oc_1', text: '你好呀，我是 Odi！' }), false);
    assert.equal(shouldUseFeishuCard({ chatId: 'oc_1', text: 'Hi! Ready whenever you are.' }), false);
    assert.equal(shouldUseFeishuCard({ chatId: 'oc_1', text: '```ts\nconsole.log(1);\n```' }), true);
    assert.equal(shouldUseFeishuCard({ chatId: 'oc_1', text: '| 方案 | 时长 |\n| --- | --- |\n| A | 2h |' }), true);
    assert.equal(shouldUseFeishuCard({ chatId: 'oc_1', text: '## 今日进度\n全部已完成' }), true);
    assert.equal(shouldUseFeishuCard({ chatId: 'oc_1', text: '> 重要提示：已保存草稿' }), true);
    assert.equal(shouldUseFeishuCard({ chatId: 'oc_1', text: '• 第一项\n• 第二项\n• 第三项' }), true);
    assert.equal(shouldUseFeishuCard({ chatId: 'oc_1', text: '短消息', subtitle: '副标题' }), true);
    assert.equal(shouldUseFeishuCard({ chatId: 'oc_1', text: '短消息', footer: '提示' }), true);
    assert.equal(shouldUseFeishuCard({ chatId: 'oc_1', text: '短消息' }, 1), true);
  });

  it('enforces Feishu Card 2.0 table limits (max 2 compact tables, <=5 rows) without corrupting fenced code blocks', () => {
    const md = [
      '### 方案总览',
      '| 方案 | 风格 | 耗时 |',
      '| --- | --- | --- |',
      '| A | 极简 | 10s |',
      '| B | 复古 | 12s |',
      '',
      '| 渠道 | 状态 |',
      '| --- | --- |',
      '| 飞书 | 已连接 |',
      '| 微信 | 已连接 |',
      '',
      '| 第三张表 | 说明 |',
      '| --- | --- |',
      '| 指标 X | 应转为列表 |',
      '',
      '| 编号 | 名称 | 状态 |',
      '| --- | --- | --- |',
      '| 1 | 任务一 | 完成 |',
      '| 2 | 任务二 | 完成 |',
      '| 3 | 任务三 | 进行中 |',
      '| 4 | 任务四 | 待确认 |',
      '| 5 | 任务五 | 完成 |',
      '| 6 | 任务六 | 完成 |',
      '',
      '```md',
      '| 代码里的表 | 不应被改写 |',
      '| --- | --- |',
      '| 保留原样 | OK |',
      '```',
    ].join('\n');

    const sanitized = sanitizeFeishuCardMarkdown(md);
    // First 2 compact tables preserved
    assert.ok(sanitized.includes('| 方案 | 风格 | 耗时 |'));
    assert.ok(sanitized.includes('| 渠道 | 状态 |'));
    // 3rd table converted to bullets
    assert.ok(!sanitized.includes('| 第三张表 | 说明 |'));
    assert.ok(sanitized.includes('• **指标 X** — 说明: 应转为列表'));
    // >5-row table converted to bullets
    assert.ok(!sanitized.includes('| 编号 | 名称 | 状态 |'));
    assert.ok(sanitized.includes('• **6** — 名称: 任务六 · 状态: 完成'));
    // Fenced code block preserved verbatim
    assert.ok(sanitized.includes('| 代码里的表 | 不应被改写 |'));
    assert.ok(sanitized.includes('| 保留原样 | OK |'));
  });

  it('handles Feishu webhook security, AES decrypt, post parsing, group mention matching, card callbacks, and Lark domain', async () => {
    clearFeishuTokenCache();
    assert.equal(feishuBaseUrl('lark'), 'https://open.larksuite.com');
    assert.equal(feishuBaseUrl('feishu'), 'https://open.feishu.cn');

    const encryptKey = 'feishu-suite-enc-key';
    const verificationToken = 'feishu-suite-vtok';
    const ch = makeChannel('feishu', {
      config: normalizeChannelConfig('feishu', { domain: 'lark' }),
      credentials: { appId: 'cli_lark', appSecret: 'sec_lark', encryptKey, verificationToken },
      botIdentity: { botId: 'ou_bot_self', botName: 'Odi Lark' },
    });

    // Reject bad signature
    const challengeBody = JSON.stringify({ type: 'url_verification', token: verificationToken, challenge: 'ok_chal' });
    const badSigRes = await feishuAdapter.handleWebhook!(ch, {
      method: 'POST',
      headers: { 'x-lark-request-timestamp': '1700000100', 'x-lark-request-nonce': 'n1', 'x-lark-signature': 'deadbeef' },
      query: {},
      rawBody: challengeBody,
    }, { onInbound: async () => {} });
    assert.equal(badSigRes.status, 401);

    // Reject wrong verification token
    const wrongTokBody = JSON.stringify({ type: 'url_verification', token: 'wrong', challenge: 'no' });
    const wrongTokRes = await feishuAdapter.handleWebhook!(ch, {
      method: 'POST',
      headers: { 'x-lark-request-timestamp': '1700000100', 'x-lark-request-nonce': 'n1', 'x-lark-signature': feishuSign(encryptKey, '1700000100', 'n1', wrongTokBody) },
      query: {},
      rawBody: wrongTokBody,
    }, { onInbound: async () => {} });
    assert.equal(wrongTokRes.status, 401);

    // Accept encrypted post message in a group mentioning botOpenId
    const postEvent = {
      header: { event_id: 'ev_post_1', event_type: 'im.message.receive_v1', token: verificationToken },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice' } },
        message: {
          message_id: 'om_post_1',
          root_id: 'om_root_1',
          chat_id: 'oc_grp_1',
          chat_type: 'group',
          message_type: 'post',
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_self' } }],
          content: JSON.stringify({
            zh_cn: {
              title: '设计需求',
              content: [[{ tag: 'text', text: '@_user_1 帮我做一张春季海报' }]],
            },
          }),
        },
      },
    };
    const encRaw = JSON.stringify({ encrypt: encryptFeishuBody(encryptKey, JSON.stringify(postEvent)) });
    const captured: InboundChannelEvent[] = [];
    const postRes = await feishuAdapter.handleWebhook!(ch, {
      method: 'POST',
      headers: { 'x-lark-request-timestamp': '1700000101', 'x-lark-request-nonce': 'n2', 'x-lark-signature': feishuSign(encryptKey, '1700000101', 'n2', encRaw) },
      query: {},
      rawBody: encRaw,
    }, { onInbound: async (evt) => { captured.push(evt); } });
    assert.equal(postRes.status, 200);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.isMentioned, true);
    assert.equal(captured[0]?.threadKey, 'oc_grp_1:om_root_1');
    assert.equal(captured[0]?.text, '设计需求\n帮我做一张春季海报');

    // Reject missing signature header when encryptKey is configured
    const missingSigRes = await feishuAdapter.handleWebhook!(ch, {
      method: 'POST',
      headers: { 'x-lark-request-timestamp': '1700000100', 'x-lark-request-nonce': 'n1' },
      query: {},
      rawBody: challengeBody,
    }, { onInbound: async () => {} });
    assert.equal(missingSigRes.status, 401);

    // Reject missing header.token when verificationToken is configured
    const missingTokRaw = JSON.stringify({
      header: { event_id: 'ev_no_tok', event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_alice' } },
        message: { message_id: 'om_no_tok', chat_id: 'oc_1', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'hi' }) },
      },
    });
    const missingTokRes = await feishuAdapter.handleWebhook!(ch, {
      method: 'POST',
      headers: { 'x-lark-request-timestamp': '1700000100', 'x-lark-request-nonce': 'n1', 'x-lark-signature': feishuSign(encryptKey, '1700000100', 'n1', missingTokRaw) },
      query: {},
      rawBody: missingTokRaw,
    }, { onInbound: async () => {} });
    assert.equal(missingTokRes.status, 401);

    // App echo message ignored
    const appEcho = {
      header: { event_id: 'ev_app_echo', event_type: 'im.message.receive_v1', token: verificationToken },
      event: {
        sender: { sender_type: 'app', sender_id: { open_id: 'ou_bot_self' } },
        message: { message_id: 'om_echo', chat_id: 'oc_1', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'self' }) },
      },
    };
    const appEchoRaw = JSON.stringify(appEcho);
    await feishuAdapter.handleWebhook!(ch, {
      method: 'POST',
      headers: { 'x-lark-request-timestamp': '1700000102', 'x-lark-request-nonce': 'n3', 'x-lark-signature': feishuSign(encryptKey, '1700000102', 'n3', appEchoRaw) },
      query: {},
      rawBody: appEchoRaw,
    }, { onInbound: async (evt) => { captured.push(evt); } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(captured.length, 1);

    // Group mention mismatch (mentions someone else)
    const otherMention = {
      header: { event_id: 'ev_other_m', event_type: 'im.message.receive_v1', token: verificationToken },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_bob' } },
        message: {
          message_id: 'om_other_m',
          chat_id: 'oc_grp_1',
          chat_type: 'group',
          message_type: 'text',
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_someone_else' } }],
          content: JSON.stringify({ text: '@_user_1 hello' }),
        },
      },
    };
    const otherMentionRaw = JSON.stringify(otherMention);
    await feishuAdapter.handleWebhook!(ch, {
      method: 'POST',
      headers: { 'x-lark-request-timestamp': '1700000103', 'x-lark-request-nonce': 'n4', 'x-lark-signature': feishuSign(encryptKey, '1700000103', 'n4', otherMentionRaw) },
      query: {},
      rawBody: otherMentionRaw,
    }, { onInbound: async (evt) => { captured.push(evt); } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(captured[1]?.isMentioned, false);

    // card.action.trigger callback parsing
    const cbEvent = {
      header: { event_id: 'ev_cb_1', event_type: 'card.action.trigger', token: verificationToken },
      event: {
        operator: { open_id: 'ou_alice' },
        context: { open_chat_id: 'oc_dm_1', open_message_id: 'om_card_1' },
        action: { value: { kind: 'approve', targetId: 'ap_42' } },
      },
    };
    const cbEventRaw = JSON.stringify(cbEvent);
    await feishuAdapter.handleWebhook!(ch, {
      method: 'POST',
      headers: { 'x-lark-request-timestamp': '1700000104', 'x-lark-request-nonce': 'n5', 'x-lark-signature': feishuSign(encryptKey, '1700000104', 'n5', cbEventRaw) },
      query: {},
      rawBody: cbEventRaw,
    }, { onInbound: async (evt) => { captured.push(evt); } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(captured[2]?.text, '/approve');
    assert.deepEqual(captured[2]?.interactionAction, { kind: 'approve', targetId: 'ap_42' });

    // Confirm Lark domain used for auth & send
    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      seenUrls.push(String(input));
      if (String(input).includes('tenant_access_token')) return jsonResponse({ code: 0, tenant_access_token: 'lark_tok', expire: 7200 });
      return jsonResponse({ code: 0, data: { message_id: 'om_lark_1' } });
    };
    await feishuAdapter.sendMessage(ch, { chatId: 'oc_dm_1', text: 'Hello Lark' }, mockFetch);
    assert.ok(seenUrls.every((u) => u.startsWith(`${feishuBaseUrl('lark')}/`)));
  });

  it('runs full Feishu + Odi end-to-end flow: greeting, rich card deliverable, background PATCH lifecycle, approval callback, /deploy, /help, /status, /invite + /join, and 230099 fallback', async () => {
    clearFeishuTokenCache();
    const dir = await mkdtemp(path.join(tmpdir(), 'om-ch-feishu-e2e-'));
    try {
      const cipher = new ChannelCredentialCipher({ AUTH_MODE: 'dev', ALLOW_INSECURE_DEV_AUTH: true, NODE_ENV: 'test' });
      const store = createLocalChannelStore(dir, cipher);
      const coord = createLocalChannelCoordinator();
      const owner = { workspaceId: '00000000-0000-4000-8000-000000000001', ownerId: '00000000-0000-4000-8000-000000000002' };
      const ch = await store.create({
        id: '88888888-8888-4888-8888-888888888888',
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        platform: 'feishu',
        name: 'Odi Feishu',
        enabled: true,
        transport: 'websocket',
        config: normalizeChannelConfig('feishu', {
          domain: 'feishu',
          accessPolicy: 'pairing',
          allowedSenders: ['ou_owner'],
          allowWebDeploy: true,
          routingMode: 'personal_agent',
        }),
        credentials: { appId: 'cli_e2e', appSecret: 'sec_e2e' },
        webhookSecretHash: null,
        botIdentity: { botId: 'ou_bot', botName: 'Odi Bot' },
      });

      const wireCalls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
      let rejectCardWith230099 = false;
      let msgSeq = 0;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        let body: Record<string, unknown> = {};
        if (typeof init?.body === 'string') {
          try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = {}; }
        }
        wireCalls.push({ url, method, body });
        if (url.includes('/tenant_access_token/internal')) return jsonResponse({ code: 0, tenant_access_token: 'tok_feishu_e2e', expire: 7200 });
        if (url.includes('/im/v1/images')) return jsonResponse({ code: 0, data: { image_key: 'img_e2e_1' } });
        if (url.includes('/im/v1/files')) return jsonResponse({ code: 0, data: { file_key: 'file_e2e_1' } });
        if (url.includes('/reactions') && method === 'POST') return jsonResponse({ code: 0, data: { reaction_id: 'rx_1' } });
        if (url.includes('/reactions/') && method === 'DELETE') return jsonResponse({ code: 0 });
        if (method === 'PATCH') return jsonResponse({ code: 0 });
        if (url.includes('/im/v1/messages')) {
          if (rejectCardWith230099 && body.msg_type === 'interactive') {
            return jsonResponse({ code: 230099, msg: 'card table number over limit' });
          }
          msgSeq += 1;
          return jsonResponse({ code: 0, data: { message_id: `om_e2e_${msgSeq}` } });
        }
        return jsonResponse({ code: 0 });
      };

      const hiddenSeen: string[] = [];
      let pendingAsyncCallback: (() => Promise<void>) | null = null;
      let approvalState: 'waiting' | 'idle' = 'waiting';
      const router = createChannelRouter({
        store,
        coordinator: coord,
        runner: {
          runTurn: async (_o, input) => {
            hiddenSeen.push(input.hiddenInstructions ?? '');
            return {
              chatId: 'direct_chat_1',
              state: 'idle',
              assistantText: '协作任务已完成！\n\n| 模块 | 状态 |\n| --- | --- |\n| 海报 | 已完成 |',
              artifacts: [{ id: 'a1', kind: 'design-project', projectId: 'des_1', title: 'Spring Coffee' }],
              approvals: [],
            };
          },
          stopTurn: async () => {},
          answerApproval: async (_o, chatId, _id, accepted) => {
            approvalState = 'idle';
            return {
              chatId,
              state: 'idle',
              assistantText: accepted ? '已批准，继续渲染！' : '已取消。',
              artifacts: [{ id: 'a1', kind: 'design-project', projectId: 'des_1', title: 'Spring Coffee' }],
              approvals: [],
            };
          },
          getChat: async (_o, chatId) => ({
            chatId,
            state: approvalState,
            assistantText: 'ok',
            artifacts: [{ id: 'a1', kind: 'design-project', projectId: 'des_1', title: 'Spring Coffee' }],
            approvals: approvalState === 'waiting' ? [{ id: 'ap_1', title: '发布视频', estimatedCredits: 8 }] : [],
          }),
          readArtifactBytes: async () => ({
            bytes: Buffer.from([1, 2, 3]),
            mimeType: 'image/png',
            filename: 'poster.png',
          }),
        },
        personalAgent: {
          getAssistantName: async () => 'Odi',
          handleChannelTurn: async (_o, input) => {
            if (input.text.includes('你好')) {
              return { text: '你好呀，我是 Odi！随时告诉我你想做什么。', links: [], actions: [] };
            }
            if (input.text.includes('海报')) {
              pendingAsyncCallback = async () => {
                await input.onProgress?.({ step: '正在生成视觉方案' });
                await input.onAsyncResult?.({
                  title: '✨ 春季咖啡海报已完成',
                  text: '已为你准备好主视觉方案。\n\n| 尺寸 | 用途 |\n| --- | --- |\n| 1080×1920 | 朋友圈海报 |\n| 1200×630 | 公众号封面 |',
                  links: [{ label: '在线预览', url: '/design-preview/p1/index.html' }],
                  artifacts: [{ id: 'img1', kind: 'asset-image', assetId: 'as1', versionId: 'v1', title: 'poster.png' }],
                  actions: [{ id: 'w_1', chatId: 'w_1', label: '发布上线', kind: 'deploy' }],
                  activeWorkerChatId: 'w_1',
                  workerResult: {
                    chatId: 'w_1',
                    state: 'idle',
                    assistantText: '完成',
                    artifacts: [{ id: 'img1', kind: 'asset-image', assetId: 'as1', versionId: 'v1', title: 'poster.png' }],
                    approvals: [],
                  },
                });
              };
              return {
                text: '已经在后台开始制作海报啦，完成后立刻把卡片发给你！',
                links: [],
                actions: [],
                activeWorkerChatId: 'w_1',
                dispatchedBackground: true,
              };
            }
            return { text: '收到！', links: [], actions: [] };
          },
        },
        deploy: {
          publishProject: async (_o, input) => ({
            status: input.requireApproval ? 'approval_required' : 'published',
            url: input.requireApproval ? null : 'https://spring.example.com',
            approvalUrl: input.requireApproval ? 'https://studio.example.com/approve/des_1' : null,
            targetKind: input.targetKind,
            projectId: input.projectId,
          }),
          stopPublication: async (_o, input) => ({ status: 'stopped', targetKind: input.targetKind, projectId: input.projectId }),
          getPublicationStatus: async (_o, input) => ({ status: 'published', url: 'https://spring.example.com', targetKind: input.targetKind, projectId: input.projectId }),
        },
        publicOrigin: 'https://studio.example.com',
        previewOrigin: 'https://preview.example.com',
        fetchImpl: mockFetch,
      });

      // 1. Odi greeting via Feishu (PATCHed into progress card as Schema 2.0)
      await router.handleInbound(ch, {
        channelId: ch.id, platform: 'feishu', eventId: 'fe_1', chatId: 'oc_owner', threadKey: 'oc_owner',
        messageId: 'om_u_1', senderId: 'ou_owner', chatType: 'dm', isMentioned: true, text: '你好',
      }, { adapter: feishuAdapter });
      assert.ok(wireCalls.some((c) => c.method === 'POST' && c.body.msg_type === 'interactive' && String(c.body.content).includes('"schema":"2.0"')));
      assert.ok(wireCalls.some((c) => c.method === 'PATCH' && String(c.body.content).includes('Odi')));

      // 2. Background creative handoff -> progress -> async completion with image + preview URL + deploy button
      await router.handleInbound(ch, {
        channelId: ch.id, platform: 'feishu', eventId: 'fe_2', chatId: 'oc_owner', threadKey: 'oc_owner',
        messageId: 'om_u_2', senderId: 'ou_owner', chatType: 'dm', isMentioned: true, text: '帮我做一张春季咖啡海报',
      }, { adapter: feishuAdapter });
      assert.ok(pendingAsyncCallback);
      await pendingAsyncCallback!();
      const finalCardCall = wireCalls.filter((c) => c.method === 'PATCH').at(-1);
      assert.ok(finalCardCall);
      const finalCard = JSON.parse(String(finalCardCall!.body.content)) as {
        schema: string;
        body: { elements: Array<Record<string, unknown>> };
      };
      assert.equal(finalCard.schema, '2.0');
      assert.ok(finalCard.body.elements.some((e) => e.tag === 'img' && e.img_key === 'img_e2e_1'));
      assert.ok(JSON.stringify(finalCard).includes('https://preview.example.com/design-preview/p1/index.html'));
      assert.ok(JSON.stringify(finalCard).includes('"type":"callback"'));

      // 3. Direct session /help, /invite + /join, /status, group mention guard, dedup, approval callback, /deploy
      const directCh = {
        ...ch,
        config: { ...ch.config, routingMode: 'direct_session' as const, groupRequireMention: true },
      };
      const grpIgnored = await router.handleInbound(directCh, {
        channelId: ch.id, platform: 'feishu', eventId: 'fe_grp_skip', chatId: 'oc_g', threadKey: 'oc_g',
        senderId: 'ou_owner', chatType: 'group', isMentioned: false, text: '普通闲聊',
      }, { adapter: feishuAdapter });
      assert.equal(grpIgnored.ignoredReason, 'mention_required');

      const helpRes = await router.handleInbound(directCh, {
        channelId: ch.id, platform: 'feishu', eventId: 'fe_help', chatId: 'oc_d', threadKey: 'oc_d',
        senderId: 'ou_owner', chatType: 'dm', isMentioned: true, text: '/help',
      }, { adapter: feishuAdapter });
      assert.equal(helpRes.command, 'help');

      // Duplicate event ignored
      const dupHelp = await router.handleInbound(directCh, {
        channelId: ch.id, platform: 'feishu', eventId: 'fe_help', chatId: 'oc_d', threadKey: 'oc_d',
        senderId: 'ou_owner', chatType: 'dm', isMentioned: true, text: '/help',
      }, { adapter: feishuAdapter });
      assert.equal(dupHelp.ignoredReason, 'duplicate_event');

      const invRes = await router.handleInbound(directCh, {
        channelId: ch.id, platform: 'feishu', eventId: 'fe_inv', chatId: 'oc_d', threadKey: 'oc_d',
        senderId: 'ou_owner', chatType: 'dm', isMentioned: true, text: '/invite',
      }, { adapter: feishuAdapter });
      const code = /\/join ([A-Z0-9]{8})/.exec(invRes.replies[0]?.text ?? '')?.[1];
      assert.ok(code);
      const joinRes = await router.handleInbound(directCh, {
        channelId: ch.id, platform: 'feishu', eventId: 'fe_join', chatId: 'oc_collab', threadKey: 'oc_collab',
        senderId: 'ou_collab', chatType: 'dm', isMentioned: true, text: `/join ${code}`,
      }, { adapter: feishuAdapter });
      assert.equal(joinRes.command, 'join');

      const updatedDirectCh = { ...directCh, config: (await store.getByOwner(owner, ch.id))!.config };
      await router.handleInbound(updatedDirectCh, {
        channelId: ch.id, platform: 'feishu', eventId: 'fe_turn', chatId: 'oc_collab', threadKey: 'oc_collab',
        senderId: 'ou_collab', chatType: 'dm', isMentioned: true, text: '查看项目状态',
      }, { adapter: feishuAdapter });
      assert.ok(hiddenSeen[0]?.includes('Feishu interactive cards'));

      // /status while waiting
      const statusRes = await router.handleInbound(updatedDirectCh, {
        channelId: ch.id, platform: 'feishu', eventId: 'fe_st', chatId: 'oc_collab', threadKey: 'oc_collab',
        senderId: 'ou_collab', chatType: 'dm', isMentioned: true, text: '/status',
      }, { adapter: feishuAdapter });
      assert.equal(statusRes.command, 'status');

      // Simulated card.action.trigger approval click
      const approveRes = await router.handleInbound(updatedDirectCh, {
        channelId: ch.id, platform: 'feishu', eventId: 'fe_ap', chatId: 'oc_collab', threadKey: 'oc_collab',
        senderId: 'ou_collab', chatType: 'dm', isMentioned: true, text: '/approve',
        interactionAction: { kind: 'approve', targetId: 'ap_1' },
      }, { adapter: feishuAdapter });
      assert.match(approveRes.replies[0]?.text ?? '', /已批准/);

      // /deploy
      const depRes = await router.handleInbound(updatedDirectCh, {
        channelId: ch.id, platform: 'feishu', eventId: 'fe_dep', chatId: 'oc_collab', threadKey: 'oc_collab',
        senderId: 'ou_collab', chatType: 'dm', isMentioned: true, text: '/deploy design',
      }, { adapter: feishuAdapter });
      assert.equal(depRes.command, 'deploy');

      // 4. Card rejected with 230099 falls back cleanly to image + formatted text with link/action/footer hints
      rejectCardWith230099 = true;
      const beforeFb = wireCalls.length;
      await feishuAdapter.sendMessage(ch, {
        chatId: 'oc_fb',
        title: '等待你的确认',
        subtitle: '海报导出',
        cardTone: 'approval',
        text: '请确认导出设置。',
        links: [{ label: '查看详情', url: 'https://studio.example.com/p/1' }],
        actions: [
          { id: 'ap_2', label: '确认', kind: 'approve' },
          { id: 'ap_2', label: '取消', kind: 'reject' },
        ],
        footer: '确认后立刻执行',
        media: [{ kind: 'image', filename: 'a.png', mimeType: 'image/png', bytes: Buffer.from([9, 8]) }],
      }, mockFetch);
      const fbCalls = wireCalls.slice(beforeFb);
      assert.ok(fbCalls.some((c) => c.body.msg_type === 'image'));
      const fbTextCall = fbCalls.find((c) => c.body.msg_type === 'text');
      assert.ok(fbTextCall);
      const fbPayload = JSON.parse(String(fbTextCall!.body.content)) as { text: string };
      assert.ok(fbPayload.text.includes('海报导出'));
      assert.ok(fbPayload.text.includes('🔗 查看详情: https://studio.example.com/p/1'));
      assert.ok(fbPayload.text.includes('/approve'));
      assert.ok(fbPayload.text.includes('确认后立刻执行'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('WeChat (iLink QR + WeCom) semantic formatting, typing indicator & end-to-end flows', () => {
  it('formats casual replies without clutter and transforms rich replies cleanly for mobile WeChat', () => {
    // Plain short casual replies stay untouched
    assert.equal(formatWechatOutboundText({ chatId: 'u1', text: 'Hello!' }), 'Hello!');
    assert.equal(formatWechatOutboundText({ chatId: 'u1', text: '你好呀，我是 Odi！' }), '你好呀，我是 Odi！');

    // sanitizeWechatMarkdown mirrors openclaw-weixin filter rules
    const rawMd = [
      '##### 小标题五级',
      '###### 小标题六级',
      '这是 *中文斜体* 和 _下划线斜体_ 以及 ***粗斜体***，但 **重点加粗** 和 *English italic* 保留。',
      '查看 [预览页](https://preview.example.com/p1) 和 [https://example.com/raw](https://example.com/raw)',
      '![本地图](http://127.0.0.1:4173/motion-api/assets/a1/versions/v1/file)',
      '![远程封面](https://cdn.example.com/cover.png)',
      '`*code_span*` 保持不变',
      '```md',
      '##### 代码里的标题',
      '*代码里的中文斜体*',
      '![img](https://example.com/in-code.png)',
      '```',
      '| 名称 | 类型 | 状态 | 备注 |',
      '| --- | --- | --- | --- |',
      '| 海报 | PNG | 已完成 | 高清版 |',
      '',
      '| 项 | 值 |',
      '| --- | --- |',
      '| 尺寸 | 1080p |',
    ].join('\n');
    const clean = sanitizeWechatMarkdown(rawMd);
    assert.ok(clean.includes('**小标题五级**'));
    assert.ok(clean.includes('**小标题六级**'));
    assert.ok(clean.includes('这是 中文斜体 和 下划线斜体 以及 粗斜体，但 **重点加粗** 和 *English italic* 保留。'));
    assert.ok(clean.includes('预览页（https://preview.example.com/p1）'));
    assert.ok(clean.includes('https://example.com/raw'));
    assert.ok(!clean.includes('![本地图]'));
    assert.ok(!clean.includes('127.0.0.1:4173'));
    assert.ok(!clean.includes('![远程封面]'));
    assert.ok(clean.includes('🖼️ 远程封面 — https://cdn.example.com/cover.png'));
    assert.ok(clean.includes('`*code_span*`'));
    assert.ok(clean.includes('##### 代码里的标题'));
    assert.ok(clean.includes('*代码里的中文斜体*'));
    assert.ok(clean.includes('![img](https://example.com/in-code.png)'));
    // Wide 4-column table converted to bullets; compact 2-column table preserved
    assert.ok(!clean.includes('| 名称 | 类型 | 状态 | 备注 |'));
    assert.ok(clean.includes('• **海报** — 类型: PNG · 状态: 已完成 · 备注: 高清版'));
    assert.ok(clean.includes('| 项 | 值 |'));

    // Structured outbound message adds emblem, subtitle, deduplicates links, adds action reply hints, and footer
    const rich = formatWechatOutboundText({
      chatId: 'u1',
      title: '春季咖啡海报已完成',
      subtitle: '主视觉 + 封面一套',
      statusLabel: '已完成',
      cardTone: 'done',
      text: '已生成并上传：[在线预览](https://preview.example.com/p1)',
      links: [
        { label: '在线预览', url: 'https://preview.example.com/p1' },
        { label: '下载原图', url: 'https://studio.example.com/dl/1' },
      ],
      actions: [{ id: 'w1', label: '发布', kind: 'deploy' }],
      footer: '想换配色直接告诉我',
    });
    assert.ok(rich.startsWith('✨ 春季咖啡海报已完成\n主视觉 + 封面一套'));
    const withDistinctStatus = formatWechatOutboundText({
      chatId: 'u1',
      title: '春季咖啡海报',
      statusLabel: '已完成',
      cardTone: 'done',
      text: '已生成！',
    });
    assert.ok(withDistinctStatus.startsWith('✨ 春季咖啡海报 · 已完成\n\n已生成！'));
    assert.ok(rich.includes('🔗 相关链接'));
    assert.equal(rich.match(/https:\/\/preview\.example\.com\/p1/g)?.length, 1);
    assert.ok(rich.includes('• 下载原图: https://studio.example.com/dl/1'));
    assert.ok(rich.includes('🚀 回复 /deploy 一键发布公开链接'));
    assert.ok(rich.includes('💬 想换配色直接告诉我'));

    // Approval hint without duplicate when body omits slash command
    const approval = formatWechatOutboundText({
      chatId: 'u1',
      title: '🤔 等待确认',
      cardTone: 'approval',
      text: '生成 4K 视频预计消耗 12 积分。',
      actions: [
        { id: 'a1', label: 'Approve', kind: 'approve' },
        { id: 'a1', label: 'Reject', kind: 'reject' },
      ],
    });
    assert.ok(!approval.startsWith('🤔 🤔'));
    assert.ok(approval.includes('👉 回复 /approve 确认继续，或 /reject 取消'));
  });

  it('sends strictly scoped, TTL-cached, best-effort WeChat iLink typing indicators via getconfig + sendtyping', async () => {
    let now = 1_700_100_000_000;
    setWechatIlinkNowForTests(() => now);
    clearWechatIlinkContextCache();

    const acctA = makeChannel('wechat', {
      id: 'aaaa0000-0000-4000-8000-000000000001',
      credentials: { ilinkBotToken: 'tok_typing_a', ilinkBotId: 'bot_a@im.bot' },
    });
    const acctB = makeChannel('wechat', {
      id: 'bbbb0000-0000-4000-8000-000000000002',
      credentials: { ilinkBotToken: 'tok_typing_b', ilinkBotId: 'bot_b@im.bot' },
    });

    const calls: Array<{ endpoint: string; body: Record<string, unknown> }> = [];
    let getConfigCount = 0;
    let mode: 'ok' | 'ret-2' | 'ret-14' | 'throw' = 'ok';
    const mockFetch: typeof fetch = async (input, init) => {
      const endpoint = new URL(String(input)).pathname;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ endpoint, body });
      if (mode === 'throw') throw new Error('network down');
      if (mode === 'ret-2') return jsonResponse({ ret: -2, errmsg: 'invalid ctx' });
      if (mode === 'ret-14') return jsonResponse({ ret: -14, errmsg: 'expired' });
      if (endpoint.endsWith('/getconfig')) {
        getConfigCount += 1;
        return jsonResponse({ ret: 0, typing_ticket: `ticket_${getConfigCount}` });
      }
      return jsonResponse({ ret: 0 });
    };

    try {
      // Missing context_token -> zero fetch calls
      await wechatAdapter.sendTyping!(acctA, { chatId: 'peer_1' }, mockFetch);
      assert.equal(calls.length, 0);

      // Mismatch guard -> zero fetch calls
      await wechatAdapter.sendTyping!(
        acctA,
        { chatId: 'peer_1', contextMeta: { contextToken: 'ctx_1', contextPeerId: 'peer_2' } },
        mockFetch,
      );
      assert.equal(calls.length, 0);

      // First call fetches typing_ticket and sends status=1 with base_info
      await wechatAdapter.sendTyping!(
        acctA,
        { chatId: 'peer_1', contextMeta: { contextToken: 'ctx_1' } },
        mockFetch,
      );
      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.endpoint, '/ilink/bot/getconfig');
      assert.equal(calls[0]?.body.ilink_user_id, 'peer_1');
      assert.equal(calls[0]?.body.context_token, 'ctx_1');
      assert.deepEqual(calls[0]?.body.base_info, { channel_version: ILINK_CHANNEL_VERSION });
      assert.equal(calls[1]?.endpoint, '/ilink/bot/sendtyping');
      assert.equal(calls[1]?.body.typing_ticket, 'ticket_1');
      assert.equal(calls[1]?.body.status, 1);

      // Second call within TTL reuses cached ticket (no extra getconfig)
      now += ILINK_TYPING_TICKET_TTL_MS - 1;
      await wechatAdapter.sendTyping!(
        acctA,
        { chatId: 'peer_1', contextMeta: { contextToken: 'ctx_1' } },
        mockFetch,
      );
      assert.equal(getConfigCount, 1);
      assert.equal(calls.at(-1)?.body.typing_ticket, 'ticket_1');

      // Different account with same peer_1 does NOT reuse acctA's ticket
      await wechatAdapter.sendTyping!(
        acctB,
        { chatId: 'peer_1', contextMeta: { contextToken: 'ctx_b1' } },
        mockFetch,
      );
      assert.equal(getConfigCount, 2);
      assert.equal(calls.at(-1)?.body.typing_ticket, 'ticket_2');

      // At exact TTL expiry, acctA refreshes ticket
      now += 1;
      await wechatAdapter.sendTyping!(
        acctA,
        { chatId: 'peer_1', contextMeta: { contextToken: 'ctx_1' } },
        mockFetch,
      );
      assert.equal(getConfigCount, 3);
      assert.equal(calls.at(-1)?.body.typing_ticket, 'ticket_3');

      // Best-effort network throw never propagates
      mode = 'throw';
      await assert.doesNotReject(() =>
        wechatAdapter.sendTyping!(acctA, { chatId: 'peer_1', contextMeta: { contextToken: 'ctx_1' } }, mockFetch),
      );

      // ret=-2 evicts peer_1 ticket without throwing
      mode = 'ret-2';
      await assert.doesNotReject(() =>
        wechatAdapter.sendTyping!(acctA, { chatId: 'peer_1', contextMeta: { contextToken: 'ctx_1' } }, mockFetch),
      );
      mode = 'ok';
      await wechatAdapter.sendTyping!(acctA, { chatId: 'peer_1', contextMeta: { contextToken: 'ctx_1' } }, mockFetch);
      assert.equal(getConfigCount, 4);

      // ret=-14 clears acctA only without throwing
      mode = 'ret-14';
      await assert.doesNotReject(() =>
        wechatAdapter.sendTyping!(acctA, { chatId: 'peer_1', contextMeta: { contextToken: 'ctx_1' } }, mockFetch),
      );
      mode = 'ok';
      const beforeB = getConfigCount;
      await wechatAdapter.sendTyping!(acctB, { chatId: 'peer_1', contextMeta: { contextToken: 'ctx_b1' } }, mockFetch);
      assert.equal(getConfigCount, beforeB);
    } finally {
      setWechatIlinkNowForTests(null);
      clearWechatIlinkContextCache();
    }
  });

  it('runs complete WeChat iLink QR + Odi + direct session + WeCom enterprise flows', async () => {
    clearWechatIlinkContextCache();
    const dir = await mkdtemp(path.join(tmpdir(), 'om-ch-wx-full-'));
    try {
      const cipher = new ChannelCredentialCipher({ AUTH_MODE: 'dev', ALLOW_INSECURE_DEV_AUTH: true, NODE_ENV: 'test' });
      const store = createLocalChannelStore(dir, cipher);
      const coord = createLocalChannelCoordinator();
      const owner = { workspaceId: '00000000-0000-4000-8000-000000000001', ownerId: '00000000-0000-4000-8000-000000000002' };

      // 1. QR lifecycle: wait -> scaned -> confirmed / expired
      const qrStates = ['wait', 'scaned', 'confirmed', 'expired'] as const;
      let qrIdx = 0;
      const qrFetch: typeof fetch = async (input) => {
        const s = String(input);
        if (s.includes('get_bot_qrcode')) {
          return jsonResponse({ qrcode: 'qr_full', qrcode_img_content: 'https://weixin.qq.com/x/full' });
        }
        const status = qrStates[qrIdx++] ?? 'expired';
        return jsonResponse(
          status === 'confirmed'
            ? { status, bot_token: 'bt_qr_fake', ilink_bot_id: 'bot_qr@im.bot', ilink_user_id: 'user_qr@im.wechat' }
            : { status },
        );
      };
      const qrInit = await startWechatIlinkQr('https://ilinkai.weixin.qq.com', qrFetch);
      assert.ok(qrInit.qrcodeSvg.includes('<svg'));
      assert.equal((await pollWechatIlinkQr(qrInit.qrcode, undefined, qrFetch)).status, 'wait');
      assert.equal((await pollWechatIlinkQr(qrInit.qrcode, undefined, qrFetch)).status, 'scaned');
      assert.equal((await pollWechatIlinkQr(qrInit.qrcode, undefined, qrFetch)).status, 'confirmed');
      assert.equal((await pollWechatIlinkQr(qrInit.qrcode, undefined, qrFetch)).status, 'expired');

      // 2. End-to-end iLink router + Odi + chunking with unique client_ids
      const wxCh = await store.create({
        id: '99999999-9999-4999-8999-999999999999',
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        platform: 'wechat',
        name: 'WeChat Odi',
        enabled: true,
        transport: 'polling',
        config: normalizeChannelConfig('wechat', {
          wechatMode: 'ilink',
          accessPolicy: 'pairing',
          allowedSenders: ['owner_wx@im.wechat'],
          allowWebDeploy: true,
          routingMode: 'personal_agent',
        }),
        credentials: { ilinkBotToken: 'bt_full_fake', ilinkBotId: 'bot_full@im.bot' },
        webhookSecretHash: null,
        botIdentity: { botId: 'bot_full@im.bot', botName: 'WeChat Odi' },
      });

      const sentTexts: string[] = [];
      const clientIds: string[] = [];
      let typingSent = 0;
      const wxFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.includes('/getconfig')) return jsonResponse({ ret: 0, typing_ticket: 'tk_e2e' });
        if (url.includes('/sendtyping')) {
          typingSent += 1;
          return jsonResponse({ ret: 0 });
        }
        if (url.includes('/sendmessage')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            msg?: { client_id?: string; item_list?: Array<{ text_item?: { text?: string } }> };
          };
          clientIds.push(body.msg?.client_id ?? '');
          sentTexts.push(body.msg?.item_list?.[0]?.text_item?.text ?? '');
          return jsonResponse({ ret: 0, message_id: 7540358660493852999 });
        }
        return jsonResponse({ ret: 0 });
      };

      let asyncWxFinish: (() => Promise<void>) | null = null;
      const router = createChannelRouter({
        store,
        coordinator: coord,
        runner: {
          runTurn: async () => ({
            chatId: 'wx_direct_1',
            state: 'waiting',
            assistantText: '',
            artifacts: [{ id: 'g1', kind: 'game-project', projectId: 'game_7', title: 'Neon Runner' }],
            approvals: [{ id: 'ap_wx_1', title: '生成 4K 视频', estimatedCredits: 15 }],
          }),
          stopTurn: async () => {},
          answerApproval: async (_o, chatId) => ({
            chatId,
            state: 'idle',
            assistantText: '视频已经渲染完成！',
            artifacts: [{ id: 'g1', kind: 'game-project', projectId: 'game_7', title: 'Neon Runner' }],
            approvals: [],
          }),
          getChat: async (_o, chatId) => ({
            chatId,
            state: 'waiting',
            assistantText: 'ok',
            artifacts: [{ id: 'g1', kind: 'game-project', projectId: 'game_7', title: 'Neon Runner' }],
            approvals: [{ id: 'ap_wx_1', title: '生成 4K 视频', estimatedCredits: 15 }],
          }),
        },
        personalAgent: {
          getAssistantName: async () => 'Odi',
          handleChannelTurn: async (_o, input) => {
            if (input.text.includes('你好')) {
              return { text: '你好呀，我是 Odi！', links: [], actions: [] };
            }
            asyncWxFinish = async () => {
              await input.onAsyncResult?.({
                title: '网站已生成',
                text: '![预览](https://cdn.example.com/site.png)\n\n点击下方链接立即体验。',
                links: [{ label: '在线体验', url: 'https://preview.example.com/site' }],
                actions: [{ id: 'w_wx', chatId: 'w_wx', label: '发布', kind: 'deploy' }],
                activeWorkerChatId: 'w_wx',
              });
            };
            return {
              text: '已经在后台搭建网站啦，做好立刻发给你！',
              links: [],
              actions: [],
              activeWorkerChatId: 'w_wx',
              dispatchedBackground: true,
            };
          },
        },
        deploy: {
          publishProject: async (_o, input) => ({
            status: 'published',
            url: 'https://neon-runner.example.com',
            targetKind: input.targetKind,
            projectId: input.projectId,
          }),
          stopPublication: async (_o, input) => ({ status: 'stopped', targetKind: input.targetKind, projectId: input.projectId }),
          getPublicationStatus: async (_o, input) => ({ status: 'published', url: 'https://neon-runner.example.com', targetKind: input.targetKind, projectId: input.projectId }),
        },
        publicOrigin: 'https://studio.example.com',
        previewOrigin: 'https://preview.example.com',
        fetchImpl: wxFetch,
      });

      // Greeting via Odi triggers sendTyping and records honest accepted status + sanitized session
      await router.handleInbound(wxCh, {
        channelId: wxCh.id, platform: 'wechat', eventId: 'wx_1', chatId: 'owner_wx@im.wechat',
        threadKey: 'owner_wx@im.wechat', messageId: 'wx_1', senderId: 'owner_wx@im.wechat',
        chatType: 'dm', isMentioned: true, text: '你好', contextMeta: { contextToken: 'ctx_wx_1' },
      }, { adapter: wechatAdapter });
      assert.ok(typingSent >= 1);
      assert.ok(sentTexts[0]?.includes('你好呀，我是 Odi！'));
      assert.ok(sentTexts[0]?.includes('OpenDesign'));
      assert.ok(sentTexts[0]?.includes('https://apps.open-design.ai'));
      assert.ok(sentTexts[0]?.includes('https://github.com/nexu-io/open-design'));
      const wxSessions = await store.listSessions(wxCh.id, 10);
      assert.equal(wxSessions[0]?.superAgentChatId, PERSONAL_AGENT_SESSION_ID);

      // Background handoff + async completion with cleaned image link & /deploy hint
      await router.handleInbound(wxCh, {
        channelId: wxCh.id, platform: 'wechat', eventId: 'wx_2', chatId: 'owner_wx@im.wechat',
        threadKey: 'owner_wx@im.wechat', messageId: 'wx_2', senderId: 'owner_wx@im.wechat',
        chatType: 'dm', isMentioned: true, text: '做一个个人主页', contextMeta: { contextToken: 'ctx_wx_2' },
      }, { adapter: wechatAdapter });
      await asyncWxFinish!();
      const asyncText = sentTexts.at(-1)!;
      assert.ok(asyncText.includes('🖼️ 预览 — https://cdn.example.com/site.png'));
      assert.ok(!asyncText.includes('![预览]'));
      assert.ok(asyncText.includes('🔗 相关链接'));
      assert.ok(asyncText.includes('/deploy'));

      // Direct session collaborator /invite + /join -> approval -> /approve -> /deploy
      const invRes = await router.handleInbound(wxCh, {
        channelId: wxCh.id, platform: 'wechat', eventId: 'wx_3', chatId: 'owner_wx@im.wechat',
        threadKey: 'owner_wx@im.wechat', messageId: 'wx_3', senderId: 'owner_wx@im.wechat',
        chatType: 'dm', isMentioned: true, text: '/invite', contextMeta: { contextToken: 'ctx_wx_3' },
      }, { adapter: wechatAdapter });
      const code = /\/join ([A-Z0-9]{8})/.exec(invRes.replies[0]?.text ?? '')?.[1];
      assert.ok(code);
      await router.handleInbound(wxCh, {
        channelId: wxCh.id, platform: 'wechat', eventId: 'wx_4', chatId: 'collab@im.wechat',
        threadKey: 'collab@im.wechat', messageId: 'wx_4', senderId: 'collab@im.wechat',
        chatType: 'dm', isMentioned: true, text: `/join ${code}`, contextMeta: { contextToken: 'ctx_collab_1' },
      }, { adapter: wechatAdapter });
      const refreshedWx = (await store.getByOwner(owner, wxCh.id))!;
      await router.handleInbound(refreshedWx, {
        channelId: wxCh.id, platform: 'wechat', eventId: 'wx_5', chatId: 'collab@im.wechat',
        threadKey: 'collab@im.wechat', messageId: 'wx_5', senderId: 'collab@im.wechat',
        chatType: 'dm', isMentioned: true, text: '做一个太空跑酷游戏', contextMeta: { contextToken: 'ctx_collab_2' },
      }, { adapter: wechatAdapter });
      assert.ok(sentTexts.at(-1)?.includes('/approve'));
      await router.handleInbound(refreshedWx, {
        channelId: wxCh.id, platform: 'wechat', eventId: 'wx_6', chatId: 'collab@im.wechat',
        threadKey: 'collab@im.wechat', messageId: 'wx_6', senderId: 'collab@im.wechat',
        chatType: 'dm', isMentioned: true, text: '/approve', contextMeta: { contextToken: 'ctx_collab_3' },
      }, { adapter: wechatAdapter });
      assert.ok(sentTexts.at(-1)?.includes('视频已经渲染完成'));
      await router.handleInbound(refreshedWx, {
        channelId: wxCh.id, platform: 'wechat', eventId: 'wx_7', chatId: 'collab@im.wechat',
        threadKey: 'collab@im.wechat', messageId: 'wx_7', senderId: 'collab@im.wechat',
        chatType: 'dm', isMentioned: true, text: '/deploy', contextMeta: { contextToken: 'ctx_collab_4' },
      }, { adapter: wechatAdapter });
      assert.ok(sentTexts.at(-1)?.includes('https://neon-runner.example.com'));

      // >2000-char outbound chunks into multiple messages with distinct client_ids
      const beforeChunk = clientIds.length;
      const longText = Array.from({ length: 8 }, (_, idx) => `第 ${idx + 1} 段：${'这是一段足够长的中文内容用于验证分片发送。'.repeat(16)}`).join('\n\n');
      await wechatAdapter.sendMessage(wxCh, { chatId: 'owner_wx@im.wechat', text: longText, contextMeta: { contextToken: 'ctx_long' } }, wxFetch);
      const addedClientIds = clientIds.slice(beforeChunk);
      assert.ok(addedClientIds.length >= 2);
      assert.equal(new Set(addedClientIds).size, addedClientIds.length);

      // 3. WeCom enterprise mode GET echostr + POST encrypted XML + formatted send
      const aesKey = randomBytes(32).toString('base64').replace(/=+$/, '');
      const wecomCh = makeChannel('wechat', {
        config: normalizeChannelConfig('wechat', { wechatMode: 'wecom' }),
        credentials: { corpId: 'ww_corp', corpSecret: 'corp_sec', agentId: '100001', wecomToken: 'wc_tok', encodingAesKey: aesKey },
      });
      const encEcho = encryptWecomXml(aesKey, 'verify_ok', 'ww_corp');
      const getRes = await wechatAdapter.handleWebhook!(wecomCh, {
        method: 'GET',
        headers: {},
        query: {
          msg_signature: wecomSign('wc_tok', '1700', 'n1', encEcho),
          timestamp: '1700',
          nonce: 'n1',
          echostr: encEcho,
        },
        rawBody: '',
      }, { onInbound: async () => {} });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.body, 'verify_ok');

      const xmlMsg = '<xml><FromUserName><![CDATA[wx_user_ent]]></FromUserName><Content><![CDATA[企业微信测试]]></Content><MsgId>9001</MsgId></xml>';
      const encXml = encryptWecomXml(aesKey, xmlMsg, 'ww_corp');
      const entInbound: InboundChannelEvent[] = [];
      const postEnt = await wechatAdapter.handleWebhook!(wecomCh, {
        method: 'POST',
        headers: {},
        query: {
          msg_signature: wecomSign('wc_tok', '1701', 'n2', encXml),
          timestamp: '1701',
          nonce: 'n2',
        },
        rawBody: `<xml><Encrypt><![CDATA[${encXml}]]></Encrypt></xml>`,
      }, { onInbound: async (evt) => { entInbound.push(evt); } });
      assert.equal(postEnt.status, 200);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(entInbound[0]?.text, '企业微信测试');

      let wecomSentText = '';
      await wechatAdapter.sendMessage(
        wecomCh,
        {
          chatId: 'wx_user_ent',
          title: '发布完成',
          cardTone: 'done',
          text: '已上线！',
          links: [{ label: '访问链接', url: 'https://ent.example.com' }],
        },
        async (input, init) => {
          if (String(input).includes('/gettoken')) return jsonResponse({ errcode: 0, access_token: 'wc_access', expires_in: 7200 });
          const body = JSON.parse(String(init?.body ?? '{}')) as { text?: { content?: string } };
          wecomSentText = body.text?.content ?? '';
          return jsonResponse({ errcode: 0 });
        },
      );
      assert.ok(wecomSentText.includes('✨ 发布完成'));
      assert.ok(wecomSentText.includes('https://ent.example.com'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('surfaces OpenDesign branding, product studio portals, and GitHub open-source entry points on Feishu and WeChat', async () => {
    clearFeishuTokenCache();
    clearWechatIlinkContextCache();
    const dir = await mkdtemp(path.join(tmpdir(), 'om-ch-brand-'));
    try {
      const cipher = new ChannelCredentialCipher({ AUTH_MODE: 'dev', ALLOW_INSECURE_DEV_AUTH: true, NODE_ENV: 'test' });
      const store = createLocalChannelStore(dir, cipher);
      const coord = createLocalChannelCoordinator();
      const owner = { workspaceId: '00000000-0000-4000-8000-000000000001', ownerId: '00000000-0000-4000-8000-000000000002' };

      const feishuCh = await store.create({
        id: '12121212-1212-4121-8121-121212121212',
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        platform: 'feishu',
        name: 'Feishu Brand Bot',
        enabled: true,
        transport: 'websocket',
        config: normalizeChannelConfig('feishu', {
          accessPolicy: 'open',
          routingMode: 'direct_session',
          groupRequireMention: true,
        }),
        credentials: { appId: 'cli_brand', appSecret: 'sec_brand' },
        webhookSecretHash: null,
        botIdentity: { botId: 'ou_bot', botName: 'Odi Feishu' },
      });

      const wxCh = await store.create({
        id: '34343434-3434-4343-8343-343434343434',
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        platform: 'wechat',
        name: 'WeChat Brand Bot',
        enabled: true,
        transport: 'polling',
        config: normalizeChannelConfig('wechat', {
          wechatMode: 'ilink',
          accessPolicy: 'pairing',
          allowedSenders: ['owner_b@im.wechat'],
          routingMode: 'personal_agent',
        }),
        credentials: { ilinkBotToken: 'bt_brand_fake', ilinkBotId: 'bot_b@im.bot' },
        webhookSecretHash: null,
        botIdentity: { botId: 'bot_b@im.bot', botName: 'Odi WeChat' },
      });

      const feishuPayloads: Array<Record<string, unknown>> = [];
      let rejectFeishuCard = false;
      const feishuFallbackTexts: string[] = [];
      const wxTexts: string[] = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
        if (url.includes('/tenant_access_token/internal')) {
          return jsonResponse({ code: 0, tenant_access_token: 'tok_brand', expire: 7200 });
        }
        if (url.includes('/im/v1/messages')) {
          const method = init?.method ?? 'GET';
          if (rejectFeishuCard && body.msg_type === 'interactive') {
            return jsonResponse({ code: 11310, msg: 'card rejected' });
          }
          if (method === 'PATCH' && typeof body.content === 'string') {
            feishuPayloads.push(JSON.parse(body.content) as Record<string, unknown>);
          } else if (body.msg_type === 'interactive') {
            feishuPayloads.push(JSON.parse(String(body.content)) as Record<string, unknown>);
          } else if (body.msg_type === 'text') {
            const parsed = JSON.parse(String(body.content)) as { text: string };
            feishuFallbackTexts.push(parsed.text);
          }
          return jsonResponse({ code: 0, data: { message_id: `om_b_${feishuPayloads.length}` } });
        }
        if (url.includes('/sendmessage')) {
          const msg = body.msg as { item_list?: Array<{ text_item?: { text?: string } }> } | undefined;
          wxTexts.push(msg?.item_list?.[0]?.text_item?.text ?? '');
          return jsonResponse({ ret: 0 });
        }
        return jsonResponse({ ret: 0 });
      };

      const router = createChannelRouter({
        store,
        coordinator: coord,
        runner: {
          runTurn: async () => ({
            chatId: 'chat_hello_1',
            state: 'idle',
            assistantText: "Hello! 👋 I'm your OpenDesign creative assistant.",
            artifacts: [],
            approvals: [],
          }),
          stopTurn: async () => {},
          answerApproval: async (_o, chatId) => ({ chatId, state: 'idle', assistantText: 'ok', artifacts: [], approvals: [] }),
          getChat: async () => null,
        },
        personalAgent: {
          getAssistantName: async () => 'Odi',
          handleChannelTurn: async () => ({
            text: '你好！我是 Odi，来自 OpenDesign。',
            links: [],
            actions: [],
          }),
        },
        publicOrigin: 'https://studio.example.com',
        fetchImpl: mockFetch,
      });

      // 1. Feishu group greeting (matching screenshot scenario: @mention hello, no artifacts)
      await router.handleInbound(feishuCh, {
        channelId: feishuCh.id, platform: 'feishu', eventId: 'fb_hello_1', chatId: 'oc_grp',
        threadKey: 'oc_grp', messageId: 'om_u_hello', senderId: 'ou_user', chatType: 'group',
        isMentioned: true, text: 'hello',
      }, { adapter: feishuAdapter });

      const greetingCard = feishuPayloads.at(-1) as {
        schema: string;
        header: {
          title: { content: string };
          subtitle: { content: string };
          text_tag_list: Array<{ text: { content: string } }>;
        };
        body: { elements: Array<Record<string, unknown>> };
      };
      assert.equal(greetingCard.schema, '2.0');
      assert.equal(greetingCard.header.title.content, 'OpenDesign');
      assert.ok(greetingCard.header.subtitle.content.includes('Open. by design'));
      assert.ok(greetingCard.header.subtitle.content.includes('The Full-Stack AI-Native Creative Suite'));
      assert.equal(greetingCard.header.text_tag_list[0]?.text.content, 'Open Source');
      const cardStr = JSON.stringify(greetingCard);
      assert.ok(cardStr.includes('View OpenDesign Tasks'));
      assert.ok(!cardStr.includes('Open session'));
      assert.ok(!cardStr.includes('Open in Super Agent'));
      assert.ok(cardStr.includes('OpenDesign Cloud'));
      assert.ok(cardStr.includes('https://apps.open-design.ai'));
      assert.ok(cardStr.includes('GitHub'));
      assert.ok(cardStr.includes('https://github.com/nexu-io/open-design'));
      const footerEl = greetingCard.body.elements.at(-1) as { tag: string; content: string };
      assert.equal(footerEl.tag, 'markdown');
      assert.ok(footerEl.content.includes("<font color='grey'>OpenDesign · Open. by design</font>"));
      assert.ok(!footerEl.content.includes('Powered by'));
      assert.ok(footerEl.content.includes('[Studio](https://studio.example.com/explore)'));
      assert.ok(footerEl.content.includes('[Game](https://studio.example.com/game)'));
      assert.ok(footerEl.content.includes('[Design](https://studio.example.com/design)'));
      assert.ok(footerEl.content.includes('[Motion](https://studio.example.com/motion)'));
      assert.ok(footerEl.content.includes('[GitHub](https://github.com/nexu-io/open-design)'));
      assert.ok(!/<font[^>]*>[^<]*\[[^\]]+\]\([^)]+\)/.test(footerEl.content));

      // 2. Feishu card fallback preserves OpenDesign portal links
      rejectFeishuCard = true;
      await feishuAdapter.sendMessage(feishuCh, {
        chatId: 'oc_fb_brand',
        text: 'Hello!',
        brandPortals: [
          { label: 'Studio', url: 'https://studio.example.com/explore' },
          { label: 'GitHub', url: 'https://github.com/nexu-io/open-design' },
        ],
      }, mockFetch);
      assert.ok(feishuFallbackTexts.at(-1)?.includes('OpenDesign'));
      assert.ok(feishuFallbackTexts.at(-1)?.includes('https://github.com/nexu-io/open-design'));

      // 3. WeChat Odi greeting & /help include OpenDesign, Cloud, and GitHub without duplicating URLs
      await router.handleInbound(wxCh, {
        channelId: wxCh.id, platform: 'wechat', eventId: 'wx_b_hello', chatId: 'owner_b@im.wechat',
        threadKey: 'owner_b@im.wechat', messageId: 'wx_b_hello', senderId: 'owner_b@im.wechat',
        chatType: 'dm', isMentioned: true, text: '你好', contextMeta: { contextToken: 'ctx_b_1' },
      }, { adapter: wechatAdapter });
      const wxGreeting = wxTexts.at(-1)!;
      assert.ok(wxGreeting.includes('OpenDesign · Odi'));
      assert.ok(wxGreeting.includes('https://apps.open-design.ai'));
      assert.ok(wxGreeting.includes('https://github.com/nexu-io/open-design'));

      // Direct /help on WeChat shows studios & open-source links with zero raw markdown brackets
      const directWx = { ...wxCh, config: { ...wxCh.config, routingMode: 'direct_session' as const } };
      await router.handleInbound(directWx, {
        channelId: wxCh.id, platform: 'wechat', eventId: 'wx_b_help', chatId: 'owner_b@im.wechat',
        threadKey: 'owner_b@im.wechat', messageId: 'wx_b_help', senderId: 'owner_b@im.wechat',
        chatType: 'dm', isMentioned: true, text: '/help', contextMeta: { contextToken: 'ctx_b_2' },
      }, { adapter: wechatAdapter });
      const wxHelp = wxTexts.at(-1)!;
      assert.ok(wxHelp.includes('Game Studio / OpenGame'));
      assert.ok(wxHelp.includes('Design Studio'));
      assert.ok(wxHelp.includes('Motion Studio'));
      assert.equal(wxHelp.match(/https:\/\/github\.com\/nexu-io\/open-design/g)?.length, 1);
      assert.ok(!/\[[^\]]+\]\(https?:\/\//.test(wxHelp));
      assert.equal(formatWechatOutboundText({ chatId: 'u1', text: 'Hello!' }), 'Hello!');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
