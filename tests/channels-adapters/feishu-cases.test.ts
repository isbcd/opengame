import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLOUD_API_PREFIX } from '../../shared/api-paths.ts';
import { normalizeChannelConfig } from '../../shared/channels.ts';
import { buildFeishuCardPayload } from '../../src/channels/adapters/feishu-cards.ts';
import { parseFeishuEventPayload } from '../../src/channels/adapters/feishu.ts';
import { getChannelAdapter } from '../../src/channels/adapters/index.ts';
import { createCloudChannelAdapters } from '../../src/channels/cloud-adapters.ts';
import {
  buildPersonalAgentOutboundMessage,
  formatArtifactsLinks,
} from '../../src/channels/router-helpers.ts';
import { createLocalChannelCoordinator } from '../../src/channels/stores/redis-coord.ts';
import type {
  ChannelStorePort,
  ChannelSuperAgentRunner,
  DecryptedChannel,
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


}
