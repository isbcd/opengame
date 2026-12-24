import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeChannelConfig } from '../../shared/channels.ts';
import { buildFeishuCardPayload } from '../../src/channels/adapters/feishu-cards.ts';
import { parseFeishuEventPayload } from '../../src/channels/adapters/feishu.ts';
import { getChannelAdapter } from '../../src/channels/adapters/index.ts';
import { createChannelInteraction, markProgressMessageFinalized } from '../../src/channels/interaction.ts';
import { createLocalChannelCoordinator } from '../../src/channels/stores/redis-coord.ts';
import type { ChannelAdapter, DecryptedChannel, OutboundChannelMessage } from '../../src/channels/types.ts';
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
