import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLOUD_API_PREFIX } from '../../shared/api-paths.ts';
import { normalizeChannelConfig } from '../../shared/channels.ts';
import { buildFeishuCardPayload } from '../../src/channels/adapters/feishu-cards.ts';
import { parseFeishuEventPayload } from '../../src/channels/adapters/feishu.ts';
import { getChannelAdapter } from '../../src/channels/adapters/index.ts';
import { createCloudChannelAdapters } from '../../src/channels/cloud-adapters.ts';
import { createChannelInteraction, markProgressMessageFinalized } from '../../src/channels/interaction.ts';
import {
  buildPersonalAgentOutboundMessage,
  formatArtifactsLinks,
} from '../../src/channels/router-helpers.ts';
import { createLocalChannelCoordinator } from '../../src/channels/stores/redis-coord.ts';
import type {
  ChannelAdapter,
  ChannelStorePort,
  ChannelSuperAgentRunner,
  DecryptedChannel,
  OutboundChannelMessage,
} from '../../src/channels/types.ts';
import { createChannelRouter } from '../../src/channels/router.ts';

export function registerFeishuAdapterTests() {

function makeTestChannel(overrides: Partial<DecryptedChannel> = {}): DecryptedChannel {
  const now = new Date().toISOString();
  return {
    id: 'ch-test-1',
    workspaceId: 'ws-test-1',
    ownerId: 'owner-1',
    platform: 'feishu',
    name: 'Test Feishu Channel',
    enabled: true,
    transport: 'feishu_ws',
    status: 'connected',
    lastError: null,
    lastConnectedAt: now,
    lastEventAt: null,
    botIdentity: { botId: 'bot-1', botName: 'TestBot' },
    config: normalizeChannelConfig('feishu', {
      accessPolicy: 'allowlist',
      allowedSenders: ['owner-sender'],
    }),
    credentials: { appId: 'cli_test', appSecret: ['test', 'secret', 'val'].join('_') },
    webhookSecretHash: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('Feishu adapter isolates group threads via message.thread_id and keeps consistent zh/en non-text attachment fallback (OPEND-8921, OPEND-8902)', async () => {
  const feishuChannel = makeTestChannel({
    platform: 'feishu',
    transport: 'feishu_ws',
    config: normalizeChannelConfig('feishu', { domain: 'feishu', accessPolicy: 'allowlist', allowedSenders: ['ou_tester'] }),
  });
  const larkChannel = makeTestChannel({
    platform: 'feishu',
    transport: 'feishu_ws',
    config: normalizeChannelConfig('feishu', { domain: 'lark', accessPolicy: 'allowlist', allowedSenders: ['ou_tester'] }),
  });

  // 1. Distinct topic thread_ids in the same Feishu group produce distinct threadKeys (even without root_id)
  const topicX = parseFeishuEventPayload(feishuChannel, {
    header: { event_id: 'ev-x', event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_tester' } },
      message: {
        message_id: 'om_x',
        thread_id: 'omt_topic_x',
        chat_id: 'oc_group_1',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 PHOENIX-X' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'bot_1' } }],
      },
    },
  }, 'bot_1');
  const topicY = parseFeishuEventPayload(feishuChannel, {
    header: { event_id: 'ev-y', event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_tester' } },
      message: {
        message_id: 'om_y',
        thread_id: 'omt_topic_y',
        chat_id: 'oc_group_1',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 ORION-Y' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'bot_1' } }],
      },
    },
  }, 'bot_1');
  assert.equal(topicX?.threadId, 'omt_topic_x');
  assert.equal(topicX?.threadKey, 'oc_group_1:omt_topic_x');
  assert.equal(topicY?.threadId, 'omt_topic_y');
  assert.equal(topicY?.threadKey, 'oc_group_1:omt_topic_y');
  assert.notEqual(topicX?.threadKey, topicY?.threadKey);

  // 2. Both image and file attachments on Feishu CN return consistent zh-CN non-contradictory copy, and Lark returns en-US
  const sentCards: Array<{ title?: string; text: string }> = [];
  const router = createChannelRouter({
    store: {
      getSession: async () => null,
      upsertSession: async () => ({}) as never,
      recordMessage: async () => ({}) as never,
      updateRuntimeState: async () => {},
    } as never,
    coordinator: createLocalChannelCoordinator(),
    runner: {
      runTurn: async () => { throw new Error('must not run'); },
      stopTurn: async () => {},
      answerApproval: async () => ({ chatId: 'c1', state: 'idle', assistantText: '', artifacts: [], approvals: [] }),
      getChat: async () => null,
    },
    publicOrigin: 'https://studio.example.test',
  });
  const captureAdapter = {
    ...getChannelAdapter('feishu'),
    sendMessage: async (_ch: DecryptedChannel, msg: { title?: string; text: string }) => {
      sentCards.push({ title: msg.title, text: msg.text });
      return { messageId: `m-${sentCards.length}` };
    },
  };

  const pngEvent = parseFeishuEventPayload(feishuChannel, {
    header: { event_id: 'ev-png', event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_tester' } },
      message: { message_id: 'om_png', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'image', content: JSON.stringify({ image_key: 'img_1' }) },
    },
  });
  const fileEvent = parseFeishuEventPayload(feishuChannel, {
    header: { event_id: 'ev-txt', event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_tester' } },
      message: { message_id: 'om_txt', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'file', content: JSON.stringify({ file_key: 'file_1' }) },
    },
  });
  const larkFileEvent = parseFeishuEventPayload(larkChannel, {
    header: { event_id: 'ev-lark-txt', event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_tester' } },
      message: { message_id: 'om_lark_txt', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'file', content: JSON.stringify({ file_key: 'file_2' }) },
    },
  });

  await router.handleInbound(feishuChannel, pngEvent!, { adapter: captureAdapter });
  await router.handleInbound(feishuChannel, fileEvent!, { adapter: captureAdapter });
  await router.handleInbound(larkChannel, larkFileEvent!, { adapter: captureAdapter });

  assert.equal(sentCards.length, 3);
  assert.match(sentCards[0]!.text, /纯文本/);
  assert.doesNotMatch(sentCards[0]!.text, /PNG\/JPEG\/WebP/i);
  assert.match(sentCards[1]!.text, /纯文本/, 'Feishu CN file attachment must also reply in zh-CN');
  assert.doesNotMatch(sentCards[1]!.text, /PNG\/JPEG\/WebP/i);
  assert.match(sentCards[2]!.text, /plain text/i, 'Lark international file attachment must reply in en-US');
  assert.doesNotMatch(sentCards[2]!.text, /PNG\/JPEG\/WebP/i);

  // 3. Feishu card callbacks preserve threadId/threadKey, and file/fallback image replies keep reply_in_thread
  const threadedCard = buildFeishuCardPayload({
    chatId: 'oc_group_1',
    threadId: 'omt_topic_x',
    replyToMessageId: 'om_x',
    text: 'Ready to publish',
    actions: [{ id: 'proj-1', sessionId: 'sess-1', label: 'Publish live', kind: 'deploy' }],
  });
  const cardBody = (threadedCard.body as { elements: Array<Record<string, unknown>> }).elements;
  const colSet = cardBody.find((el) => el.tag === 'column_set') as {
    columns: Array<{ elements: Array<{ behaviors: Array<{ value: Record<string, unknown> }> }> }>;
  };
  const callbackVal = colSet.columns[0]!.elements[0]!.behaviors[0]!.value;
  assert.equal(callbackVal.threadId, 'omt_topic_x');

  const cardClickEvent = parseFeishuEventPayload(feishuChannel, {
    header: { event_id: 'ev-card-1', event_type: 'card.action.trigger' },
    event: {
      operator: { open_id: 'ou_tester' },
      context: { open_chat_id: 'oc_group_1', open_message_id: 'om_card_1' },
      action: { value: callbackVal },
    },
  });
  assert.equal(cardClickEvent?.threadId, 'omt_topic_x');
  assert.equal(cardClickEvent?.threadKey, 'oc_group_1:omt_topic_x');

  // Card failure fallback posts both image and file with reply_in_thread: true
  const feishuCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const feishuFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/tenant_access_token/')) {
      return Response.json({ code: 0, tenant_access_token: 'tok-thread', expire: 7200 });
    }
    if (u.includes('/im/v1/images')) {
      return Response.json({ code: 0, data: { image_key: 'img_thread_1' } });
    }
    if (u.includes('/im/v1/files')) {
      return Response.json({ code: 0, data: { file_key: 'file_thread_1' } });
    }
    const parsed = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    feishuCalls.push({ url: u, body: parsed });
    if (parsed.msg_type === 'interactive') {
      return Response.json({ code: 230099, msg: 'card render error' }, { status: 400 });
    }
    return Response.json({ code: 0, data: { message_id: 'om_reply_1' } });
  }) as typeof fetch;

  await getChannelAdapter('feishu').sendMessage(
    feishuChannel,
    {
      chatId: 'oc_group_1',
      threadId: 'omt_topic_x',
      replyToMessageId: 'om_x',
      title: 'Topic Output',
      text: 'Delivered inside topic',
      media: [
        { kind: 'image', filename: 'poster.png', mimeType: 'image/png', bytes: Buffer.from('png-bytes') },
        { kind: 'file', filename: 'notes.pdf', mimeType: 'application/pdf', bytes: Buffer.from('pdf-bytes') },
      ],
    },
    feishuFetch,
  );
  const imgCall = feishuCalls.find((c) => c.body.msg_type === 'image');
  const fileCall = feishuCalls.find((c) => c.body.msg_type === 'file');
  assert.equal(imgCall?.body.reply_in_thread, true, 'Fallback image in omt_* topic must set reply_in_thread');
  assert.equal(fileCall?.body.reply_in_thread, true, 'Supplementary file in omt_* topic must set reply_in_thread');
});

test('Feishu Card 2.0 wraps 4 link buttons into 2x2 bisect rows with localized numbered Chinese labels (OPEND-8922)', async () => {
  const channel = makeTestChannel({ platform: 'feishu', transport: 'feishu_ws' });
  const outbound = await buildPersonalAgentOutboundMessage({
    deps: {
      store: {} as ChannelStorePort,
      coordinator: createLocalChannelCoordinator(),
      runner: {} as ChannelSuperAgentRunner,
      publicOrigin: 'https://studio.example.test',
    },
    owner: { workspaceId: 'ws-1', ownerId: 'owner-1' },
    channel,
    event: {
      channelId: channel.id,
      platform: 'feishu',
      eventId: 'ev-8922',
      chatId: 'oc_dm_1',
      threadKey: 'oc_dm_1',
      senderId: 'ou_1',
      chatType: 'dm',
      isMentioned: true,
      text: '帮我画三张紫色极简星球海报',
    },
    dryRun: true,
    paRes: {
      title: '海报已完成',
      text: '已生成三张紫色极简星球海报。\n![preview](/cloud-api/super-agent/file-content?chatId=c-1&rootKey=workspace%3Ac-1&path=assets%2Fcosmic-1.png&raw=1)',
      artifacts: [
        { id: 'a1', kind: 'asset-image', title: 'Cosmic planet 3x4', downloadUrl: '/cloud-api/assets/a1/versions/v1/file?download=1' },
        { id: 'a2', kind: 'asset-image', title: 'Cyberpunk cat 4x3', downloadUrl: '/cloud-api/assets/a2/versions/v2/file?download=1' },
        { id: 'a3', kind: 'asset-image', title: 'Minimal sphere 1x1', downloadUrl: '/cloud-api/assets/a3/versions/v3/file?download=1' },
      ],
      links: [
        { label: 'Download Cosmic planet 3x4', url: '/cloud-api/assets/a1/versions/v1/file?download=1' },
        { label: 'Download Cosmic planet 3x4', url: '/cloud-api/assets/a1/versions/v1/file?download=1' },
        { label: 'Download Cyberpunk cat 4x3', url: '/cloud-api/assets/a2/versions/v2/file?download=1' },
        { label: 'Download Minimal sphere 1x1', url: '/cloud-api/assets/a3/versions/v3/file?download=1' },
      ],
      actions: [],
    },
  });

  // 3 deduplicated localized numbered download buttons + 打开 Odi = 4 buttons, zero raw English "Download ..."
  assert.equal(outbound.links?.length, 4);
  assert.deepEqual(
    outbound.links!.map((l) => l.label),
    ['下载图片 1', '下载图片 2', '下载图片 3', '打开 Odi'],
  );

  // Feishu Card 2.0 splits 4 link buttons into two 2-column bisect rows (never 4 buttons on 1 row)
  const card = buildFeishuCardPayload(outbound);
  const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements;
  const markdownEl = elements.find((el) => el.tag === 'markdown') as { content: string };
  assert.equal(markdownEl.content.includes('/super-agent/file-content'), false, 'Markdown must not leak clickable /super-agent/file-content URLs');
  const linkRows = elements.filter((el) => el.tag === 'column_set') as Array<{
    flex_mode: string;
    columns: Array<{ width: string; weight?: number; elements: Array<{ text: { content: string } }> }>;
  }>;
  assert.equal(linkRows.length, 2, 'Expected 4 link buttons split across 2 rows');
  for (const row of linkRows) {
    assert.equal(row.flex_mode, 'bisect');
    assert.equal(row.columns.length, 2);
    assert.equal(row.columns[0]!.width, 'weighted');
    assert.equal(row.columns[0]!.weight, 1);
  }
  const renderedLabels = linkRows.flatMap((row) => row.columns.map((c) => c.elements[0]!.text.content));
  assert.deepEqual(renderedLabels, ['下载图片 1', '下载图片 2', '下载图片 3', '打开 Odi']);
});

test('Cloud channel runner reads Shelf _outputs image bytes for inline Feishu preview and strips fragile internal file-content buttons (OPEND-8923)', async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const readModelCalls: Array<{ chatId?: string; rootKey: string; path: string }> = [];
  let membershipActive = true;

  const { channelRunner } = createCloudChannelAdapters({
    cloudBridgeEnabled: true,
    loadBridge: async () => ({
      runChannelSuperAgentTurn: async () => ({ chatId: 'c1', state: 'idle', assistantText: '', artifacts: [], approvals: [] }),
      stopChannelSuperAgentTurn: async () => {},
      answerChannelSuperAgentApproval: async () => ({ chatId: 'c1', state: 'idle', assistantText: '', artifacts: [], approvals: [] }),
      getChannelSuperAgentChat: async () => null,
      readModelFile: async (_owner, file) => {
        if ('path' in file) {
          readModelCalls.push({ chatId: file.chatId, rootKey: file.rootKey, path: file.path });
          return pngBytes;
        }
        return undefined;
      },
    }),
    resolveChannelSession: () => undefined,
    resolveTrackingActor: async () => undefined,
    authStore: {
      findMembership: async () => (membershipActive ? ({ role: 'editor' } as never) : null),
    },
    authMode: 'session',
    assets: { openAssetVersionFile: async () => { throw new Error('not indexed yet'); } },
    publishApprovals: { require: async () => null },
    appOrigin: 'https://studio.example.test',
  });

  // 1. readArtifactBytes falls back to bridge.readModelFile for /cloud-api/super-agent/file-content URLs
  const targetChatId = 'de742c11-8252-4a89-8610-e503310eebdd';
  const loaded = await channelRunner.readArtifactBytes!(
    { workspaceId: 'ws-max', ownerId: 'u-1' },
    targetChatId,
    {
      id: `pilot-asset:${targetChatId}:assets/purple-planet-poster-3x4.png`,
      kind: 'asset-image',
      title: 'Purple planet poster 3x4',
      url: `/cloud-api/super-agent/file-content?chatId=${targetChatId}&rootKey=workspace%3A${targetChatId}&path=assets%2Fpurple-planet-poster-3x4.png&raw=1&v=rev-2`,
    },
  );
  assert.ok(loaded, 'Expected Shelf _outputs image bytes to be loaded for inline channel preview');
  assert.deepEqual(loaded.bytes, pngBytes);
  assert.equal(loaded.mimeType, 'image/png');
  assert.equal(loaded.filename, 'purple-planet-poster-3x4.png');
  assert.deepEqual(readModelCalls, [{
    chatId: targetChatId,
    rootKey: `workspace:${targetChatId}`,
    path: 'assets/purple-planet-poster-3x4.png',
  }]);

  // 1b. Security checks: cross-chat chatId, foreign origin, rootId, project-scoped filePath without rootKey, and revoked membership all return null
  readModelCalls.length = 0;
  const crossChat = await channelRunner.readArtifactBytes!(
    { workspaceId: 'ws-max', ownerId: 'u-1' },
    targetChatId,
    {
      id: 'art-xchat',
      kind: 'asset-image',
      url: '/cloud-api/super-agent/file-content?chatId=other-chat&rootKey=workspace%3Aother-chat&path=assets%2Fsecret.png&raw=1',
    },
  );
  const foreignOrigin = await channelRunner.readArtifactBytes!(
    { workspaceId: 'ws-max', ownerId: 'u-1' },
    targetChatId,
    {
      id: 'art-foreign',
      kind: 'asset-image',
      url: `https://evil.example.test/cloud-api/super-agent/file-content?chatId=${targetChatId}&rootKey=workspace%3A${targetChatId}&path=assets%2Fsecret.png&raw=1`,
    },
  );
  const withRootId = await channelRunner.readArtifactBytes!(
    { workspaceId: 'ws-max', ownerId: 'u-1' },
    targetChatId,
    {
      id: 'art-rootid',
      kind: 'asset-image',
      url: `/cloud-api/super-agent/file-content?chatId=${targetChatId}&rootId=reg1&rootKey=registered%3Areg1&path=assets%2Fsecret.png&raw=1`,
    },
  );
  const projectScopedWithoutRoot = await channelRunner.readArtifactBytes!(
    { workspaceId: 'ws-max', ownerId: 'u-1' },
    targetChatId,
    {
      id: 'art-game-media',
      kind: 'asset-image',
      projectId: 'game-42',
      filePath: 'assets/sprite.png',
      url: `${CLOUD_API_PREFIX}/games/game-42/play/assets/sprite.png`,
    },
  );
  membershipActive = false;
  const revokedRead = await channelRunner.readArtifactBytes!(
    { workspaceId: 'ws-max', ownerId: 'u-1' },
    targetChatId,
    {
      id: 'art-revoked',
      kind: 'asset-image',
      url: `/cloud-api/super-agent/file-content?chatId=${targetChatId}&rootKey=workspace%3A${targetChatId}&path=assets%2Fpurple-planet-poster-3x4.png&raw=1`,
    },
  );
  assert.equal(crossChat, null);
  assert.equal(foreignOrigin, null);
  assert.equal(withRootId, null);
  assert.equal(projectScopedWithoutRoot, null);
  assert.equal(revokedRead, null);
  assert.equal(readModelCalls.length, 0, 'Rejected reads must never invoke bridge.readModelFile');

  // 2. formatArtifactsLinks prefers confirmed /cloud-api/assets/.../file?download=1 and omits unindexed internal file-content URLs
  const links = formatArtifactsLinks(
    {
      chatId: 'de742c11-8252-4a89-8610-e503310eebdd',
      state: 'idle',
      assistantText: '已完成海报生成',
      approvals: [],
      artifacts: [
        {
          id: 'art-indexed',
          kind: 'asset-image',
          title: 'Purple Minimal Planet Poster 3:4',
          assetId: 'asset-poster-1',
          versionId: 'ver-poster-1',
          url: '/cloud-api/super-agent/file-content?chatId=de742c11-8252-4a89-8610-e503310eebdd&rootKey=workspace%3Ade742c11-8252-4a89-8610-e503310eebdd&path=assets%2Fposter-1.png&raw=1',
        },
        {
          id: 'art-unindexed',
          kind: 'asset-image',
          title: 'Unindexed Draft Poster',
          url: '/cloud-api/super-agent/file-content?chatId=de742c11-8252-4a89-8610-e503310eebdd&rootKey=workspace%3Ade742c11-8252-4a89-8610-e503310eebdd&path=assets%2Fposter-2.png&raw=1',
        },
      ],
    },
    'https://studio.example.test',
    undefined,
    true,
  );
  assert.equal(
    links.some((l) => l.url.includes('/super-agent/file-content')),
    false,
    'External channel buttons must not expose internal workspace file-content API links',
  );
  assert.ok(
    links.some((l) => l.label === '下载图片' && l.url === 'https://studio.example.test/cloud-api/assets/asset-poster-1/versions/ver-poster-1/file?download=1'),
    'Confirmed library asset should emit localized Download button pointing to /cloud-api/assets/.../file?download=1',
  );
});

test('Feishu regular group isolates root messages and preserves root session when follow-up enters a thread (OPEND-8921)', async () => {
  const feishuChannel = makeTestChannel({
    platform: 'feishu',
    transport: 'feishu_ws',
    config: normalizeChannelConfig('feishu', {
      domain: 'feishu',
      accessPolicy: 'allowlist',
      allowedSenders: ['ou_tester'],
    }),
  });

  const sessions = new Map<string, {
    channelId: string;
    externalThreadKey: string;
    externalChatId: string;
    externalSenderId: string;
    superAgentChatId: string;
    contextMeta?: Record<string, unknown> | null;
  }>();
  const seenTurns: Array<{ chatId?: string; text: string }> = [];
  let chatCounter = 0;

  const router = createChannelRouter({
    store: {
      getSession: async (channelId, threadKey) => sessions.get(`${channelId}:${threadKey}`) ?? null,
      upsertSession: async (input) => {
        sessions.set(`${input.channelId}:${input.externalThreadKey}`, input);
        return input as never;
      },
      deleteSession: async (channelId, threadKey) => {
        sessions.delete(`${channelId}:${threadKey}`);
      },
      recordMessage: async () => ({}) as never,
      updateRuntimeState: async () => {},
    } as never,
    coordinator: createLocalChannelCoordinator(),
    runner: {
      runTurn: async (_owner, input) => {
        seenTurns.push({ chatId: input.chatId, text: input.text });
        const chatId = input.chatId ?? `chat_${++chatCounter}`;
        return { chatId, state: 'idle', assistantText: `reply:${chatId}`, artifacts: [], approvals: [] };
      },
      stopTurn: async () => {},
      answerApproval: async () => ({ chatId: 'c1', state: 'idle', assistantText: '', artifacts: [], approvals: [] }),
      getChat: async () => null,
    },
    publicOrigin: 'https://studio.example.test',
  });
  const captureAdapter = {
    ...getChannelAdapter('feishu'),
    sendMessage: async () => ({ messageId: 'om_bot_1' }),
    updateMessage: async () => {},
    addReaction: async () => null,
    removeReaction: async () => {},
  };

  // 1. Regular group root A (no thread_id, no root_id)
  const rootA = parseFeishuEventPayload(feishuChannel, {
    header: { event_id: 'ev-reg-a', event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_tester' } },
      message: {
        message_id: 'om_root_a',
        chat_id: 'oc_group_reg',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 codename PHOENIX-X' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'bot_1' } }],
      },
    },
  }, 'bot_1');
  assert.equal(rootA?.threadKey, 'oc_group_reg:om_root_a');
  await router.handleInbound(feishuChannel, rootA!, { adapter: captureAdapter });

  // 2. Regular group root B (no thread_id, no root_id) starts a distinct session
  const rootB = parseFeishuEventPayload(feishuChannel, {
    header: { event_id: 'ev-reg-b', event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_tester' } },
      message: {
        message_id: 'om_root_b',
        chat_id: 'oc_group_reg',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 codename ORION-Y' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'bot_1' } }],
      },
    },
  }, 'bot_1');
  assert.equal(rootB?.threadKey, 'oc_group_reg:om_root_b');
  await router.handleInbound(feishuChannel, rootB!, { adapter: captureAdapter });

  // 3. Thread A reply carries thread_id omt_a AND root_id om_root_a -> must reuse root A's chat_1, not lose context or collide with B
  const replyA = parseFeishuEventPayload(feishuChannel, {
    header: { event_id: 'ev-reg-a2', event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_tester' } },
      message: {
        message_id: 'om_reply_a2',
        root_id: 'om_root_a',
        parent_id: 'om_root_a',
        thread_id: 'omt_a',
        chat_id: 'oc_group_reg',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 what is the codename?' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'bot_1' } }],
      },
    },
  }, 'bot_1');
  assert.equal(replyA?.threadKey, 'oc_group_reg:omt_a');
  assert.equal(replyA?.contextMeta?.fallbackThreadKey, 'oc_group_reg:om_root_a');
  await router.handleInbound(feishuChannel, replyA!, { adapter: captureAdapter });

  assert.equal(seenTurns.length, 3);
  assert.equal(seenTurns[0]!.chatId, undefined, 'Root A creates chat_1');
  assert.equal(seenTurns[1]!.chatId, undefined, 'Root B creates distinct chat_2 without overwriting Root A');
  assert.equal(seenTurns[2]!.chatId, 'chat_1', 'Thread A follow-up must continue Root A session chat_1');

  // 4. Bare `/new` inside Thread A deletes both omt_a and fallback root key so the next message starts fresh (no resurrection).
  const resetA = parseFeishuEventPayload(feishuChannel, {
    header: { event_id: 'ev-reg-a-new', event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_tester' } },
      message: {
        message_id: 'om_reply_a_new',
        root_id: 'om_root_a',
        parent_id: 'om_root_a',
        thread_id: 'omt_a',
        chat_id: 'oc_group_reg',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 /new' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'bot_1' } }],
      },
    },
  }, 'bot_1');
  await router.handleInbound(feishuChannel, resetA!, { adapter: captureAdapter });

  const afterResetA = parseFeishuEventPayload(feishuChannel, {
    header: { event_id: 'ev-reg-a-fresh', event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_tester' } },
      message: {
        message_id: 'om_reply_a_fresh',
        root_id: 'om_root_a',
        parent_id: 'om_root_a',
        thread_id: 'omt_a',
        chat_id: 'oc_group_reg',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 start fresh topic' }),
        mentions: [{ key: '@_user_1', id: { open_id: 'bot_1' } }],
      },
    },
  }, 'bot_1');
  await router.handleInbound(feishuChannel, afterResetA!, { adapter: captureAdapter });
  assert.equal(seenTurns[3]!.chatId, undefined, 'Message after bare /new must start a fresh session, not resurrect root chat_1');
});

test('Feishu regular group top-level commands resolve latest session and top-level /new clears prior root (OPEND-8921)', async () => {
  const feishuChannel = makeTestChannel({
    platform: 'feishu',
    transport: 'feishu_ws',
    config: normalizeChannelConfig('feishu', {
      domain: 'feishu',
      accessPolicy: 'allowlist',
      allowedSenders: ['ou_tester'],
    }),
  });

  const sessions = new Map<string, {
    channelId: string;
    externalThreadKey: string;
    externalChatId: string;
    externalSenderId: string;
    superAgentChatId: string;
    contextMeta?: Record<string, unknown> | null;
  }>();
  const seenTurns: Array<{ chatId?: string; text: string }> = [];
  const stoppedChatIds: string[] = [];
  const deployedTargets: string[] = [];
  let chatCounter = 0;

  const router = createChannelRouter({
    store: {
      getSession: async (channelId, threadKey) => sessions.get(`${channelId}:${threadKey}`) ?? null,
      upsertSession: async (input) => {
        sessions.set(`${input.channelId}:${input.externalThreadKey}`, input);
        return input as never;
      },
      deleteSession: async (channelId, threadKey) => {
        sessions.delete(`${channelId}:${threadKey}`);
      },
      recordMessage: async () => ({}) as never,
      updateRuntimeState: async () => {},
    } as never,
    coordinator: createLocalChannelCoordinator(),
    runner: {
      runTurn: async (_owner, input) => {
        seenTurns.push({ chatId: input.chatId, text: input.text });
        const chatId = input.chatId ?? `chat_cmd_${++chatCounter}`;
        return {
          chatId,
          state: 'idle',
          assistantText: `ok:${chatId}`,
          artifacts: [{ id: 'art-1', kind: 'game-project', title: 'Demo Game', projectId: 'proj_1' }],
          approvals: [],
        };
      },
      stopTurn: async (_owner, chatId) => { stoppedChatIds.push(chatId); },
      answerApproval: async () => ({ chatId: 'c1', state: 'idle', assistantText: '', artifacts: [], approvals: [] }),
      getChat: async (_owner, chatId) => ({
        chatId,
        state: 'idle',
        assistantText: `status:${chatId}`,
        artifacts: [{ id: 'art-1', kind: 'game-project', title: 'Demo Game', projectId: 'proj_1' }],
        approvals: [],
      }),
    },
    deploy: {
      publishProject: async (_owner, input) => {
        deployedTargets.push(`${input.targetKind}:${input.projectId}`);
        return { status: 'published', url: 'https://share.example.test/p/1', targetKind: input.targetKind, projectId: input.projectId };
      },
      stopPublication: async (_owner, input) => ({ status: 'stopped', targetKind: input.targetKind, projectId: input.projectId }),
      getPublicationStatus: async (_owner, input) => ({ status: 'not_published', targetKind: input.targetKind, projectId: input.projectId }),
    },
    publicOrigin: 'https://studio.example.test',
  });
  const captureAdapter = {
    ...getChannelAdapter('feishu'),
    sendMessage: async () => ({ messageId: 'om_bot_cmd' }),
    updateMessage: async () => {},
    addReaction: async () => null,
    removeReaction: async () => {},
  };

  const makeGroupMsg = (eventId: string, messageId: string, text: string, extra: Record<string, unknown> = {}) =>
    parseFeishuEventPayload(feishuChannel, {
      header: { event_id: eventId, event_type: 'im.message.receive_v1' },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_tester' } },
        message: {
          message_id: messageId,
          chat_id: 'oc_group_cmd',
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: `@_user_1 ${text}` }),
          mentions: [{ key: '@_user_1', id: { open_id: 'bot_1' } }],
          ...extra,
        },
      },
    }, 'bot_1')!;

  // 1. Root prompt creates chat_cmd_1
  await router.handleInbound(feishuChannel, makeGroupMsg('ev-cmd-1', 'om_root_cmd_1', 'build a puzzle game'), { adapter: captureAdapter });
  assert.equal(seenTurns.length, 1);

  // 2. Top-level /status, /stop, and /deploy (no thread_id/root_id) must resolve chat_cmd_1
  const statusRes = await router.handleInbound(feishuChannel, makeGroupMsg('ev-cmd-status', 'om_cmd_status', '/status'), { adapter: captureAdapter });
  assert.equal(statusRes.command, 'status');
  assert.equal(statusRes.superAgentChatId, 'chat_cmd_1');

  const stopRes = await router.handleInbound(feishuChannel, makeGroupMsg('ev-cmd-stop', 'om_cmd_stop', '/stop'), { adapter: captureAdapter });
  assert.equal(stopRes.command, 'stop');
  assert.deepEqual(stoppedChatIds, ['chat_cmd_1']);

  const deployRes = await router.handleInbound(feishuChannel, makeGroupMsg('ev-cmd-deploy', 'om_cmd_deploy', '/deploy'), { adapter: captureAdapter });
  assert.equal(deployRes.command, 'deploy');
  assert.deepEqual(deployedTargets, ['game:proj_1']);

  // 3. Top-level /new clears both the chat alias and prior root session so replying to om_root_cmd_1 starts fresh
  const newRes = await router.handleInbound(feishuChannel, makeGroupMsg('ev-cmd-new', 'om_cmd_new', '/new'), { adapter: captureAdapter });
  assert.equal(newRes.command, 'new');

  await router.handleInbound(
    feishuChannel,
    makeGroupMsg('ev-cmd-after-new', 'om_reply_after_new', 'follow up', {
      thread_id: 'omt_after_new',
      root_id: 'om_root_cmd_1',
      parent_id: 'om_root_cmd_1',
    }),
    { adapter: captureAdapter },
  );
  assert.equal(seenTurns[1]!.chatId, undefined, 'Replying to prior root after top-level /new must start a fresh session');
});

test('channel interaction awaitInitialAck exposes placeholder/reaction, guards late handoff overwrite, and closes placeholder on fallback send (OPEND-8996)', async () => {
  const feishuChannel = makeTestChannel();
  const sent: OutboundChannelMessage[] = [];
  const updated: Array<{ messageId: string; msg: OutboundChannelMessage }> = [];
  let failFinalUpdateOnce = true;

  const stubAdapter: ChannelAdapter = {
    platform: 'feishu',
    testConnection: async () => ({ ok: true }),
    sendMessage: async (_ch, msg) => {
      sent.push(msg);
      return { messageId: `om_card_${sent.length}` };
    },
    updateMessage: async (_ch, messageId, msg) => {
      if (failFinalUpdateOnce && msg.text === 'Final deliverable') {
        failFinalUpdateOnce = false;
        throw new Error('card update rejected');
      }
      updated.push({ messageId, msg });
    },
    addReaction: async () => ({ emoji: 'Typing', reactionId: 'rx_1' }),
    removeReaction: async () => {},
  };

  // 1. awaitInitialAck returns initial placeholder + working reaction handle, and late handOffBackground does not overwrite finalized card.
  const interaction1 = createChannelInteraction({
    channel: feishuChannel,
    event: {
      channelId: feishuChannel.id,
      platform: 'feishu',
      eventId: 'ev-ack-1',
      chatId: 'oc_1',
      threadKey: 'oc_1',
      messageId: 'om_user_1',
      senderId: 'ou_1',
      chatType: 'dm',
      isMentioned: true,
      text: '帮我查一下进度',
    },
    adapter: stubAdapter,
    fetchImpl: fetch,
    dryRun: false,
    ackDelayMs: 0,
  });
  await interaction1.start();
  const ack = await interaction1.awaitInitialAck(500);
  assert.equal(ack.progressMessageId, 'om_card_1');
  assert.deepEqual(ack.workingReactionHandle, { emoji: 'Typing', reactionId: 'rx_1' });

  markProgressMessageFinalized('om_card_1');
  const updatesBeforeLateHandoff = updated.length;
  await interaction1.handOffBackground(
    { chatId: 'oc_1', text: 'Late working intro', cardTone: 'working' },
    { releaseTimers: true },
  );
  assert.equal(updated.length, updatesBeforeLateHandoff, 'Late handOffBackground must not overwrite a finalized progress card');

  // 2. When finish() updateMessage fails and falls back to sendMessage, placeholder is patched to superseded done state.
  const interaction2 = createChannelInteraction({
    channel: feishuChannel,
    event: {
      channelId: feishuChannel.id,
      platform: 'feishu',
      eventId: 'ev-fallback-2',
      chatId: 'oc_1',
      threadKey: 'oc_1',
      messageId: 'om_user_2',
      senderId: 'ou_1',
      chatType: 'dm',
      isMentioned: true,
      text: '帮我总结一下',
    },
    adapter: stubAdapter,
    fetchImpl: fetch,
    dryRun: false,
    ackDelayMs: 0,
  });
  await interaction2.start();
  await interaction2.awaitInitialAck(500);
  await interaction2.finish({
    chatId: 'oc_1',
    replyToMessageId: 'om_user_2',
    title: 'Done',
    text: 'Final deliverable',
    cardTone: 'done',
    forceCard: true,
  });
  assert.ok(sent.some((m) => m.text === 'Final deliverable'), 'Fallback sendMessage must deliver the final reply');
  const supersededUpdate = updated.find((u) => u.messageId === 'om_card_2' && u.msg.cardTone === 'done');
  assert.ok(supersededUpdate, 'Placeholder card must be updated out of working state after fallback send');

  // 3. When initial card fails (awaitInitialAck yields no progressMessageId), durable handOffBackground must NOT post an orphaned working card.
  let sendAttempts = 0;
  const failFirstSendAdapter: ChannelAdapter = {
    platform: 'feishu',
    testConnection: async () => ({ ok: true }),
    sendMessage: async () => {
      sendAttempts += 1;
      if (sendAttempts === 1) throw new Error('transient send error');
      return { messageId: 'om_orphan_should_not_exist' };
    },
    updateMessage: async () => {},
  };
  const interaction3 = createChannelInteraction({
    channel: feishuChannel,
    event: {
      channelId: feishuChannel.id,
      platform: 'feishu',
      eventId: 'ev-no-orphan-3',
      chatId: 'oc_1',
      threadKey: 'oc_1',
      messageId: 'om_user_3',
      senderId: 'ou_1',
      chatType: 'dm',
      isMentioned: true,
      text: '测试不创建孤儿卡',
    },
    adapter: failFirstSendAdapter,
    fetchImpl: fetch,
    dryRun: false,
    ackDelayMs: 0,
  });
  await interaction3.start();
  const ack3 = await interaction3.awaitInitialAck(500);
  assert.equal(ack3.progressMessageId, undefined);
  await interaction3.handOffBackground(
    { chatId: 'oc_1', text: 'Working intro', cardTone: 'working' },
    { releaseTimers: true },
  );
  assert.equal(sendAttempts, 1, 'Durable handoff must not create a new working card when awaitInitialAck had no progressMessageId');

  // 4. Cross-replica guard: checkStillRunning returning false prevents handOffBackground from overwriting a card finalized on another replica.
  let crossReplicaPatches = 0;
  const crossReplicaAdapter: ChannelAdapter = {
    platform: 'feishu',
    testConnection: async () => ({ ok: true }),
    sendMessage: async () => ({ messageId: 'om_card_cross_replica' }),
    updateMessage: async () => {
      crossReplicaPatches += 1;
    },
  };
  const interaction4 = createChannelInteraction({
    channel: feishuChannel,
    event: {
      channelId: feishuChannel.id,
      platform: 'feishu',
      eventId: 'ev-cross-4',
      chatId: 'oc_1',
      threadKey: 'oc_1',
      messageId: 'om_user_4',
      senderId: 'ou_1',
      chatType: 'dm',
      isMentioned: true,
      text: '测试跨副本防覆盖',
    },
    adapter: crossReplicaAdapter,
    fetchImpl: fetch,
    dryRun: false,
    ackDelayMs: 0,
  });
  await interaction4.start();
  const ack4 = await interaction4.awaitInitialAck(500);
  assert.equal(ack4.progressMessageId, 'om_card_cross_replica');
  await interaction4.handOffBackground(
    { chatId: 'oc_1', text: 'Late working intro', cardTone: 'working' },
    { releaseTimers: true, checkStillRunning: async () => false },
  );
  assert.equal(crossReplicaPatches, 0, 'handOffBackground must not patch once checkStillRunning reports job is terminal');
});


}
