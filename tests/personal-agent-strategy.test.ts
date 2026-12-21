import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { normalizeChannelConfig } from '../shared/channels.ts';
import {
  BUSINESS_INSTRUCTIONS_BODY,
  BUSINESS_INSTRUCTIONS_MAX_CHARS,
} from '../shared/super-agent-business-instructions.ts';
import { ChannelCredentialCipher } from '../src/channels/crypto.ts';
import { createChannelRouter } from '../src/channels/router.ts';
import { createLocalChannelStore } from '../src/channels/stores/local-store.ts';
import { createLocalChannelCoordinator } from '../src/channels/stores/redis-coord.ts';
import type {
  ChannelAdapter,
  ChannelSuperAgentRunner,
  ChannelUploadedAttachment,
} from '../src/channels/types.ts';
import {
  buildOdiContextBlock,
  buildOdiSystemInstructions,
  runOdiBrainTurn,
} from '../src/personal-agent/brain.ts';
import { generateProactiveBriefs } from '../src/personal-agent/briefs.ts';
import { createHttpLlmBrainPort, resolveEnvLlmConfig } from '../src/personal-agent/llm-client.ts';
import { createLocalPersonalAgentStore } from '../src/personal-agent/local-store.ts';
import { buildMemoryDigest } from '../src/personal-agent/memory-digest.ts';
import { extractMemoriesFromMessage } from '../src/personal-agent/memory-extractor.ts';
import { createPersonalAgentRoutes } from '../src/personal-agent/routes.ts';
import { createPersonalAgentRuntime } from '../src/personal-agent/runtime.ts';
import type { PersonalAgentSessionsPort } from '../src/personal-agent/types.ts';

const OWNER = {
  workspaceId: '11111111-1111-4111-8111-111111111111',
  ownerId: '22222222-2222-4222-8222-222222222222',
};

test('Canonical L1 instructions preserve triggered refs progressive disclosure within char budget', () => {
  assert.ok(BUSINESS_INSTRUCTIONS_BODY.length <= BUSINESS_INSTRUCTIONS_MAX_CHARS);
  assert.match(BUSINESS_INSTRUCTIONS_BODY, /\(`SKILL\.md` \+ triggered refs\)/);
  assert.match(BUSINESS_INSTRUCTIONS_BODY, /attached refs/);
});

test('HTTP LLM Brain honors preferredModel during runTurn across OpenAI, Anthropic, and Google', async () => {
  const seenModels: string[] = [];
  const fakeFetch: typeof fetch = async (url, init) => {
    const urlStr = String(url);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (urlStr.includes(':generateContent')) {
      const m = /\/models\/([^:]+):generateContent/.exec(urlStr);
      seenModels.push(decodeURIComponent(m?.[1] ?? ''));
      return Response.json({ candidates: [{ content: { parts: [{ text: 'ok-google' }] } }] });
    }
    seenModels.push(String(body.model ?? ''));
    if (urlStr.includes('/messages')) {
      return Response.json({ content: [{ type: 'text', text: 'ok-anthropic' }] });
    }
    return Response.json({ choices: [{ message: { content: 'ok-openai' } }] });
  };

  for (const protocol of ['openai', 'anthropic', 'google'] as const) {
    const cfg = resolveEnvLlmConfig({
      OPENMOTION_PERSONAL_AGENT_API_KEY: 'sk-test-override-key-123456',
      OPENMOTION_PERSONAL_AGENT_PROTOCOL: protocol,
    });
    assert.ok(cfg);
    const port = createHttpLlmBrainPort(() => cfg, fakeFetch);
    const res = await port.runTurn({
      owner: OWNER,
      instructions: 'Be concise.',
      contextBlock: 'now',
      history: [],
      userText: 'hi',
      tools: [],
      preferredModel: `custom-${protocol}-model`,
      async executeTool() {
        return { ok: true, output: {} };
      },
    });
    assert.equal(res?.model, `custom-${protocol}-model`);
  }
  assert.deepEqual(seenModels, [
    'custom-openai-model',
    'custom-anthropic-model',
    'custom-google-model',
  ]);
});

test('No-LLM fallback keeps brainstorming in-thread, clarifies bare 0->1 prompts, and routes edits to active session', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pa-strat-fallback-'));
  try {
    const store = createLocalPersonalAgentStore(dir);
    const createdCalls: Array<{ text: string; policy?: string }> = [];
    const continuedCalls: Array<{ chatId: string; text: string; policy?: string }> = [];
    const sessions: PersonalAgentSessionsPort = {
      async listSessions() {
        return createdCalls.length > 0
          ? [{
              chatId: 'chat-created-1',
              title: 'Cyber Game',
              state: 'idle',
              updatedAt: new Date().toISOString(),
              messageCount: 2,
              artifactCount: 1,
              pendingApprovalCount: 0,
              latestProjectKind: 'game',
              latestProjectId: 'proj-1',
            }]
          : [];
      },
      async inspectSession() { return null; },
      async searchSessions() { return []; },
      async createAndRunSession(_owner, input) {
        createdCalls.push({ text: input.text, policy: input.paidGenerationPolicy });
        return { chatId: 'chat-created-1', state: 'idle', assistantText: 'Built v1.', artifacts: [], approvals: [] };
      },
      async sendToSession(_owner, input) {
        continuedCalls.push({ chatId: input.chatId, text: input.text, policy: input.paidGenerationPolicy });
        return { chatId: input.chatId, state: 'idle', assistantText: 'Updated title.', artifacts: [], approvals: [] };
      },
      async stopSession() {},
      async answerSessionApproval(_o, chatId) {
        return { chatId, state: 'idle', assistantText: 'ok', artifacts: [], approvals: [] };
      },
      async renameSession() { return true; },
    };

    const runtime = createPersonalAgentRuntime({
      store,
      sessions,
      publicOrigin: 'https://studio.example.com',
      schedulerSupported: false,
    });

    // 1. Brainstorming / hold-off stays in-thread (0 worker sessions spawned)
    await runtime.handleTurn(OWNER, { text: '帮我想三个春季咖啡海报创意方向，先别生图' }, { kind: 'web' });
    await runtime.handleTurn(OWNER, { text: 'What kind of game mechanics work best on mobile?' }, { kind: 'web' });
    assert.equal(createdCalls.length, 0);

    // 2. Bare 0->1 prompt pauses 1 turn for clarification, then dispatches on reply without forcing paidGenerationPolicy='auto'
    const clarifyTurn = await runtime.handleTurn(OWNER, { text: '做个赛博朋克游戏' }, { kind: 'web' });
    assert.equal(createdCalls.length, 0);
    assert.match(clarifyTurn.assistantMessage.text, /确认两个关键方向/);

    const app = createPersonalAgentRoutes({
      runtime,
      auth: async (c, next) => {
        c.set('auth', {
          workspaceId: OWNER.workspaceId,
          userId: OWNER.ownerId,
          role: 'owner',
          scopes: ['projects:read', 'projects:write', 'mcp:tools'],
          authMode: 'dev',
          authMethod: 'session_cookie',
          entry: 'web',
          effectiveWriteAccess: 'writable',
        });
        await next();
      },
    });

    const replyRes = await app.request('/turns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '按默认街机闯关，横屏像素风', locale: 'zh-CN' }),
    });
    assert.equal(replyRes.status, 200);
    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0]!.policy, undefined, 'omitted paidGenerationPolicy lets SuperAgent inherit workspace preference');

    // 3. Follow-up modification without "继续" prefix continues the focused session instead of spawning a duplicate project
    await runtime.handleTurn(OWNER, { text: '把主标题改成深绿色' }, { kind: 'web' });
    assert.equal(createdCalls.length, 1);
    assert.equal(continuedCalls.length, 1);
    assert.equal(continuedCalls[0]!.chatId, 'chat-created-1');

    // 4. Localized zh-CN briefs & digest + clean non-competitor system prompt
    const zhStateRes = await app.request('/?locale=zh-CN');
    const zhState = await zhStateRes.json();
    const spark = zhState.briefs.find((b: { id: string }) => b.id.startsWith('brief-spark'));
    assert.ok(spark);
    assert.match(spark.actionPrompt, /[\u4e00-\u9fff]/);
    assert.doesNotMatch(spark.actionPrompt, /^Create a cozy pixel-art/);
    assert.match(zhState.memoryDigest, /Cyber Game/);

    const sysPrompt = buildOdiSystemInstructions(zhState.profile);
    assert.doesNotMatch(sysPrompt, /Higgsfield/);
    assert.match(sysPrompt, /Bounded 1-turn clarification/);

    // 5. Open channels default paidGenerationPolicy to 'ask' rather than 'auto'
    const openCfg = normalizeChannelConfig('feishu', { accessPolicy: 'open' });
    assert.equal(openCfg.paidGenerationPolicy, 'ask');
    const pairingCfg = normalizeChannelConfig('feishu', { accessPolicy: 'pairing' });
    assert.equal(pairingCfg.paidGenerationPolicy, 'auto');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Owner DM attachments upload and forward through Personal Agent into async Work Agent session without blocking parallel turns', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pa-dm-att-'));
  try {
    const store = createLocalPersonalAgentStore(dir);
    const uploadedSeen: string[] = [];
    const asyncAttachmentsSeen: ChannelUploadedAttachment[][] = [];
    let finishAsync: (() => Promise<void>) | undefined;

    const sessions: PersonalAgentSessionsPort = {
      async listSessions() { return []; },
      async inspectSession() { return null; },
      async searchSessions() { return []; },
      async createAndRunSession() {
        throw new Error('Should use non-blocking startAsyncSession');
      },
      async sendToSession() {
        throw new Error('Should use non-blocking startAsyncSession');
      },
      async startAsyncSession(_owner, input, onSettled) {
        asyncAttachmentsSeen.push(input.attachments ?? []);
        finishAsync = () => onSettled({
          chatId: 'chat-async-att-1',
          state: 'idle',
          assistantText: 'Poster ready from reference image.',
          artifacts: [{ id: 'art-1', kind: 'asset-image', assetId: 'ast_1', versionId: 'ver_1', title: 'Poster' }],
          approvals: [],
        });
        return { chatId: 'chat-async-att-1', state: 'running' };
      },
      async stopSession() {},
      async answerSessionApproval(_o, chatId) {
        return { chatId, state: 'idle', assistantText: 'ok', artifacts: [], approvals: [] };
      },
      async renameSession() { return true; },
    };

    const paRuntime = createPersonalAgentRuntime({
      store,
      sessions,
      publicOrigin: 'https://studio.example.com',
    });

    const cipher = new ChannelCredentialCipher({
      AUTH_MODE: 'dev',
      ALLOW_INSECURE_DEV_AUTH: true,
      NODE_ENV: 'development',
    });
    const chStore = createLocalChannelStore(dir, cipher);
    const channel = await chStore.create({
      id: '33333333-3333-4333-8333-333333333333',
      workspaceId: OWNER.workspaceId,
      ownerId: OWNER.ownerId,
      platform: 'feishu',
      name: 'Owner Feishu',
      enabled: true,
      transport: 'websocket',
      config: normalizeChannelConfig('feishu', {
        accessPolicy: 'allowlist',
        allowedSenders: ['ou_owner'],
        routingMode: 'personal_agent',
      }),
      credentials: { appId: 'cli_a', appSecret: 'sec_a' },
      webhookSecretHash: null,
      botIdentity: null,
    });

    const runner: ChannelSuperAgentRunner = {
      async runTurn() { throw new Error('Should route through personalAgent'); },
      async stopTurn() {},
      async answerApproval(_o, chatId) { return { chatId, state: 'idle', assistantText: '', artifacts: [], approvals: [] }; },
      async getChat() { return null; },
      async uploadAttachment(_owner, input) {
        uploadedSeen.push(input.filename);
        return {
          id: 'upl-123',
          kind: 'file',
          title: input.filename,
          rootKey: 'upload',
          mimeType: input.mimeType,
          sizeBytes: input.bytes.byteLength,
        };
      },
      async readArtifactBytes() {
        return { bytes: Buffer.from('png-bytes'), mimeType: 'image/png', filename: 'poster.png' };
      },
    };

    const outboundMessages: Array<{ text: string; mediaCount: number }> = [];
    const adapter: ChannelAdapter = {
      platform: 'feishu',
      async testConnection() { return { ok: true }; },
      async parseWebhook() { return []; },
      async sendMessage(_ch, msg) {
        outboundMessages.push({ text: msg.text, mediaCount: msg.media?.length ?? 0 });
        return { messageId: `msg-${outboundMessages.length}` };
      },
    };

    const router = createChannelRouter({
      store: chStore,
      coordinator: createLocalChannelCoordinator(),
      runner,
      personalAgent: paRuntime.channelPort,
      publicOrigin: 'https://studio.example.com',
    });

    const decrypted = await chStore.getByIdPublic(channel.id);
    assert.ok(decrypted);

    const sim = await router.handleInbound(decrypted, {
      eventId: 'ev-att-1',
      chatId: 'oc_dm_1',
      chatType: 'dm',
      threadKey: 'dm:oc_dm_1',
      senderId: 'ou_owner',
      text: '根据这张参考图生成一张同风格咖啡海报',
      isMentioned: true,
      attachments: [{
        kind: 'image',
        filename: 'ref-coffee.png',
        mimeType: 'image/png',
        bytes: Buffer.from('fake-png'),
      }],
    }, { adapter });

    assert.equal(sim.handled, true);
    assert.deepEqual(uploadedSeen, ['ref-coffee.png']);
    assert.equal(asyncAttachmentsSeen.length, 1);
    assert.equal(asyncAttachmentsSeen[0]![0]?.id, 'upl-123');

    // Parallel status turn executes immediately while background worker is still running!
    const parallelStatus = await paRuntime.handleTurn(OWNER, { text: '/sessions' }, { kind: 'web' });
    assert.equal(parallelStatus.assistantMessage.role, 'assistant');

    // Settle async worker and verify outbound native media bytes were resolved via readArtifactBytes
    assert.ok(finishAsync);
    await finishAsync();
    assert.ok(outboundMessages.some((m) => m.mediaCount === 1));

    // Direct brief localization unit check
    const jaBriefs = generateProactiveBriefs({
      sessions: [],
      memories: [],
      schedules: [],
      dismissedIds: [],
      feedbackMap: {},
      locale: 'ja',
    });
    assert.match(jaBriefs[0]!.actionPrompt!, /ピクセルアート/);
    assert.match(buildMemoryDigest([], [], { name: 'Odi' }, { locale: 'zh-CN' }), /创作习惯/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Auto-memory rejects single-turn "尽量..." modifiers, separates preference keys, and surfaces turn attachments once', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pa-mem-att-'));
  try {
    assert.deepEqual(extractMemoriesFromMessage('做张春季咖啡海报，尽量留白多一点'), []);
    assert.deepEqual(extractMemoriesFromMessage('把这个游戏改简单点，尽量别太难'), []);

    const comm = extractMemoriesFromMessage('以后请用简洁的中文回复');
    assert.equal(comm.length, 1);
    assert.equal(comm[0]?.key, 'communication_preference');
    assert.match(comm[0]!.content, /简洁的中文回复/);

    const style = extractMemoriesFromMessage('我偏好极简北欧视觉风格');
    assert.equal(style.length, 1);
    assert.equal(style[0]?.key, 'style_preference');
    assert.match(style[0]!.content, /极简北欧视觉风格/);

    const store = createLocalPersonalAgentStore(dir);
    const sessions: PersonalAgentSessionsPort = {
      async listSessions() { return []; },
      async inspectSession() { return null; },
      async searchSessions() { return []; },
      async createAndRunSession() {
        return { chatId: 'chat-1', state: 'idle', assistantText: 'done', artifacts: [], approvals: [] };
      },
      async sendToSession( _owner, input) {
        return { chatId: input.chatId, state: 'idle', assistantText: 'done', artifacts: [], approvals: [] };
      },
      async stopSession() {},
      async answerApproval(_owner, chatId) {
        return { chatId, state: 'idle', assistantText: 'ok', artifacts: [], approvals: [] };
      },
      async renameSession() { return true; },
    };

    const profile = await store.getProfile(OWNER);
    const sampleAttachment: ChannelUploadedAttachment = {
      id: 'upl-ref-1',
      kind: 'uploaded-file',
      title: 'ref-coffee.png',
      mimeType: 'image/png',
    };
    const ctxBlock = buildOdiContextBlock({
      source: { kind: 'channel', platform: 'discord', channelName: 'Design Bot' },
      profile,
      memories: [],
      sessions: [],
      schedules: [],
      autoSavedMemories: [],
      attachments: [sampleAttachment],
    });
    assert.match(ctxBlock, /Attached files on this turn \(1, auto-forwarded on sessions_dispatch\): ref-coffee\.png \(image\/png\)/);

    const dispatchedAttachmentCounts: number[] = [];
    let seenContextInBrain = '';
    await runOdiBrainTurn({
      brain: {
        async runTurn(req) {
          seenContextInBrain = req.contextBlock;
          await req.executeTool('sessions_dispatch', { mode: 'new', prompt: 'Build poster A from reference' });
          await req.executeTool('sessions_dispatch', { mode: 'new', prompt: 'Build poster B variant' });
          return { text: 'Started both tasks.' };
        },
      },
      metaCtx: { owner: OWNER, store, sessions, publicOrigin: 'https://studio.example.com' },
      owner: OWNER,
      profile,
      messages: [],
      userText: '根据参考图做两版',
      source: { kind: 'channel', platform: 'discord' },
      autoSavedMemories: [],
      turnOptions: {
        allowWebDeploy: true,
        requireDeployApproval: false,
        attachments: [sampleAttachment],
      },
      async dispatchWorkerTask(_owner, _params, _source, options) {
        dispatchedAttachmentCounts.push(options.attachments?.length ?? 0);
        return {
          mode: 'started_in_background',
          chatId: `chat-${dispatchedAttachmentCounts.length}`,
          state: 'running',
          title: 'Poster',
          links: [],
          artifacts: [],
          actions: [],
        };
      },
    });
    assert.match(seenContextInBrain, /ref-coffee\.png/);
    assert.deepEqual(dispatchedAttachmentCounts, [1, 0]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('HTTP LLM Brain keeps system + history prefix static across turns for Prompt Cache hits', async () => {
  for (const protocol of ['openai', 'anthropic', 'google'] as const) {
    const capturedBodies: any[] = [];
    const fakeFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')));
      if (urlStr.includes(':generateContent')) {
        return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
      }
      if (urlStr.includes('/messages')) {
        return Response.json({ content: [{ type: 'text', text: 'ok' }] });
      }
      return Response.json({ choices: [{ message: { content: 'ok' } }] });
    };

    const cfg = resolveEnvLlmConfig({
      OPENMOTION_PERSONAL_AGENT_API_KEY: 'sk-test-cache-key-123456',
      OPENMOTION_PERSONAL_AGENT_PROTOCOL: protocol,
    });
    assert.ok(cfg);
    const port = createHttpLlmBrainPort(() => cfg, fakeFetch);

    const staticInstructions = 'You are Odi. Follow rules strictly.';
    const sharedHistory = [
      { role: 'user' as const, text: '你好' },
      { role: 'assistant' as const, text: '你好！有什么想创作的？' },
    ];

    await port.runTurn({
      owner: OWNER,
      instructions: staticInstructions,
      contextBlock: 'Current time: 2026-12-21T05:00:00.111Z\nFocused session ID: none',
      history: sharedHistory,
      userText: '帮我想三个方向',
      tools: [],
      async executeTool() { return { ok: true, output: {} }; },
    });

    await port.runTurn({
      owner: OWNER,
      instructions: staticInstructions,
      contextBlock: 'Current time: 2026-12-21T05:02:33.999Z\nFocused session ID: chat-99',
      history: [
        ...sharedHistory,
        { role: 'user', text: '帮我想三个方向' },
        { role: 'assistant', text: '这里是三个方向……' },
      ],
      userText: '选第二个方向',
      tools: [],
      async executeTool() { return { ok: true, output: {} }; },
    });

    assert.equal(capturedBodies.length, 2);
    const [b1, b2] = capturedBodies;

    if (protocol === 'openai') {
      assert.equal(b1.messages[0].content, staticInstructions);
      assert.equal(b2.messages[0].content, staticInstructions);
      assert.deepEqual(b1.messages.slice(0, 3), b2.messages.slice(0, 3));
      assert.match(b2.messages.at(-1).content, /<odi_context>[\s\S]*2026-12-21T05:02:33\.999Z[\s\S]*<\/odi_context>\n\n选第二个方向$/);
    } else if (protocol === 'anthropic') {
      assert.equal(b1.system, staticInstructions);
      assert.equal(b2.system, staticInstructions);
      assert.deepEqual(b1.messages.slice(0, 2), b2.messages.slice(0, 2));
      assert.match(b2.messages.at(-1).content, /<odi_context>[\s\S]*chat-99[\s\S]*<\/odi_context>\n\n选第二个方向$/);
    } else {
      assert.equal(b1.systemInstruction.parts[0].text, staticInstructions);
      assert.equal(b2.systemInstruction.parts[0].text, staticInstructions);
      assert.deepEqual(b1.contents.slice(0, 2), b2.contents.slice(0, 2));
      assert.match(b2.contents.at(-1).parts[0].text, /<odi_context>[\s\S]*chat-99[\s\S]*<\/odi_context>\n\n选第二个方向$/);
    }
  }
});
