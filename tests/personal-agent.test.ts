import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ChannelCredentialCipher } from '../src/channels/crypto.ts';
import { createChannelRouter } from '../src/channels/router.ts';
import { createLocalChannelStore } from '../src/channels/stores/local-store.ts';
import { createLocalChannelCoordinator } from '../src/channels/stores/redis-coord.ts';
import type {
  ChannelAdapter,
  ChannelDeployPort,
  ChannelSuperAgentRunner,
  ChannelSuperAgentTurnResult,
  InboundChannelEvent,
  OutboundChannelMessage,
} from '../src/channels/types.ts';
import type { ManagedSessionDetail, ManagedSessionSummary, PersonalAgentStateSnapshot } from '../shared/personal-agent.ts';
import { defaultPersonalAgentPersona } from '../shared/personal-agent.ts';
import { buildOdiHistory, buildOdiSystemInstructions } from '../src/personal-agent/brain.ts';
import { createHttpLlmBrainPort } from '../src/personal-agent/llm-client.ts';
import { createLocalPersonalAgentStore } from '../src/personal-agent/local-store.ts';
import { buildSessionLinks } from '../src/personal-agent/meta-tools.ts';
import { createPersonalAgentRoutes } from '../src/personal-agent/routes.ts';
import { createPersonalAgentRuntime } from '../src/personal-agent/runtime.ts';
import { computeNextRunAt } from '../src/personal-agent/scheduler.ts';
import type { PersonalAgentBrainPort, PersonalAgentSessionsPort } from '../src/personal-agent/types.ts';
import type { AuthContext } from '../src/contracts/auth.ts';

const OWNER = {
  workspaceId: '00000000-0000-4000-8000-000000000001',
  ownerId: '00000000-0000-4000-8000-000000000002',
};

function createFakeSessions() {
  const details = new Map<string, ManagedSessionDetail>();
  const hiddenInstructionsSeen: string[] = [];
  const callOrder: string[] = [];

  details.set('chat-game-1', {
    chatId: 'chat-game-1',
    title: 'Retro Space Shooter',
    state: 'idle',
    updatedAt: '2026-12-19T12:00:00.000Z',
    messageCount: 6,
    artifactCount: 1,
    pendingApprovalCount: 0,
    latestArtifactTitle: 'Star Blaster',
    latestProjectKind: 'game',
    latestProjectId: 'proj-game-1',
    previewText: 'Added boss wave and neon laser SFX.',
    digest: '- User: Build a retro shooter\n- Assistant: Added boss wave and neon laser SFX.',
    artifacts: [{ id: 'a1', kind: 'game-project', title: 'Star Blaster', projectId: 'proj-game-1' }],
    approvals: [],
  });

  details.set('chat-video-2', {
    chatId: 'chat-video-2',
    title: 'Product Launch Teaser',
    state: 'waiting',
    updatedAt: '2026-12-19T11:30:00.000Z',
    messageCount: 4,
    artifactCount: 0,
    pendingApprovalCount: 1,
    previewText: 'Waiting for credit approval to generate 10s clip.',
    digest: '- User: Make a 10s product launch teaser\n- Assistant: Waiting for approval.',
    artifacts: [],
    approvals: [{ id: 'appr-1', title: 'Generate 10s Video', estimatedCredits: 40 }],
  });

  const toSummary = (d: ManagedSessionDetail): ManagedSessionSummary => ({
    chatId: d.chatId,
    title: d.title,
    state: d.state,
    updatedAt: d.updatedAt,
    messageCount: d.messageCount,
    artifactCount: d.artifactCount,
    pendingApprovalCount: d.pendingApprovalCount,
    latestArtifactTitle: d.latestArtifactTitle,
    latestProjectKind: d.latestProjectKind,
    latestProjectId: d.latestProjectId,
    previewText: d.previewText,
  });

  const port: PersonalAgentSessionsPort = {
    async listSessions() {
      return [...details.values()].map(toSummary);
    },
    async inspectSession(_owner, chatId) {
      return details.get(chatId) ?? null;
    },
    async searchSessions(_owner, query) {
      const q = query.toLowerCase();
      return [...details.values()]
        .filter((d) => d.title.toLowerCase().includes(q) || (d.previewText?.toLowerCase().includes(q) ?? false))
        .map(toSummary);
    },
    async createAndRunSession(_owner, input): Promise<ChannelSuperAgentTurnResult> {
      hiddenInstructionsSeen.push(input.hiddenInstructions ?? '');
      callOrder.push(`create:${input.text}`);
      const id = `chat-new-${details.size + 1}`;
      const projectId = `proj-new-${details.size + 1}`;
      const detail: ManagedSessionDetail = {
        chatId: id,
        title: input.title,
        state: 'idle',
        updatedAt: new Date().toISOString(),
        messageCount: 2,
        artifactCount: 1,
        pendingApprovalCount: 0,
        latestArtifactTitle: input.title,
        latestProjectKind: 'game',
        latestProjectId: projectId,
        previewText: `Built ${input.text}`,
        digest: `- User: ${input.text}\n- Assistant: Built ${input.title}.`,
        artifacts: [{ id: `art-${id}`, kind: 'game-project', title: input.title, projectId }],
        approvals: [],
      };
      details.set(id, detail);
      return {
        chatId: id,
        state: 'idle',
        assistantText: `Finished building "${input.title}".`,
        artifacts: detail.artifacts,
        approvals: [],
      };
    },
    async sendToSession(_owner, input): Promise<ChannelSuperAgentTurnResult> {
      hiddenInstructionsSeen.push(input.hiddenInstructions ?? '');
      callOrder.push(`send:${input.chatId}:${input.text}`);
      const existing = details.get(input.chatId);
      if (!existing) throw new Error('missing');
      existing.messageCount += 2;
      return {
        chatId: existing.chatId,
        state: 'idle',
        assistantText: `Updated "${existing.title}" with: ${input.text}`,
        artifacts: existing.artifacts,
        approvals: existing.approvals,
      };
    },
    async stopSession(_owner, chatId) {
      const existing = details.get(chatId);
      if (existing) existing.state = 'cancelled';
    },
    async answerSessionApproval(_owner, chatId, approvalId, accepted): Promise<ChannelSuperAgentTurnResult> {
      const existing = details.get(chatId);
      if (!existing) throw new Error('missing');
      existing.approvals = existing.approvals.filter((a) => a.id !== approvalId);
      existing.pendingApprovalCount = existing.approvals.length;
      existing.state = 'idle';
      return {
        chatId,
        state: 'idle',
        assistantText: accepted ? 'Video generation approved and completed.' : 'Approval rejected.',
        artifacts: existing.artifacts,
        approvals: [],
      };
    },
    async renameSession(_owner, chatId, title) {
      const existing = details.get(chatId);
      if (!existing) return false;
      existing.title = title;
      return true;
    },
  };

  return { port, details, hiddenInstructionsSeen, callOrder };
}

test('Odi adopts former defaults on read and preserves explicit names and custom personas', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pa-identity-'));
  try {
    const store = createLocalPersonalAgentStore(dir);
    const initial = await store.getProfile(OWNER);
    assert.equal(initial.name, 'Odi');
    assert.match(initial.persona!, /^I'm Odi,/);
    await store.updateProfile(OWNER, { paused: true });
    const file = path.join(dir, 'personal-agent', `${OWNER.workspaceId}_${OWNER.ownerId}`, 'profile.json');
    for (const name of ['Personal Agent', 'Iris']) {
      const old = JSON.stringify({ ...initial, name, persona: defaultPersonalAgentPersona(name), paused: true });
      await writeFile(file, old);
      const migrated = await store.getProfile(OWNER);
      assert.equal(migrated.name, 'Odi');
      assert.equal(migrated.persona, initial.persona);
      assert.equal(migrated.paused, true);
      assert.equal(await readFile(file, 'utf8'), old);
    }
    const legacyOdiPersona = [
      "I'm Odi, your personal creative companion across Web and your connected messaging apps.",
      'I remember your preferences automatically, keep track of your Work Agent sessions in the background, and follow up on recurring creative routines so nothing slips through the cracks.',
      'I keep replies concise and direct — one clear sentence when one is enough, and honest suggestions when a project needs your call.',
    ].join('\n\n');
    const oldOdi = JSON.stringify({ ...initial, name: 'Odi', persona: legacyOdiPersona, paused: true });
    await writeFile(file, oldOdi);
    const migratedOdi = await store.getProfile(OWNER);
    assert.equal(migratedOdi.name, 'Odi');
    assert.equal(migratedOdi.persona, initial.persona);
    assert.match(migratedOdi.persona!, /OpenDesign \(Open\. by design\)/);
    assert.equal(migratedOdi.paused, true);
    assert.equal(await readFile(file, 'utf8'), oldOdi);
    const renamed = await store.updateProfile(OWNER, { name: 'Pip' });
    assert.match(renamed.persona!, /^I'm Pip,/);
    assert.doesNotMatch(buildOdiSystemInstructions(renamed), /Odi|欧滴/);
    const persona = 'Iris is my project name. Keep your answers short.';
    await store.updateProfile(OWNER, { persona });
    assert.equal((await store.getProfile(OWNER)).name, 'Pip');
    await store.updateProfile(OWNER, { name: 'Iris' });
    const custom = await store.getProfile(OWNER);
    assert.equal(custom.name, 'Iris');
    assert.equal(custom.persona, persona);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Odi recognizes its English and Chinese names without starting a worker for greetings', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pa-greeting-'));
  try {
    const store = createLocalPersonalAgentStore(dir);
    const sessions = createFakeSessions();
    const runtime = createPersonalAgentRuntime({ store, sessions: sessions.port, publicOrigin: 'https://studio.example.com' });
    for (const text of ['Hi Odi!', '欧弟，在吗？', '欧滴，你是谁？', 'Odi 可以并行执行多个任务吗？']) {
      const turn = await runtime.handleTurn(OWNER, { text }, { kind: 'web' });
      if (text.includes('谁')) assert.match(turn.assistantMessage.text, /Odi（欧滴）/);
      assert.deepEqual(sessions.callOrder, []);
    }
    const prompt = buildOdiSystemInstructions(await store.getProfile(OWNER));
    assert.match(prompt, /^You are Odi,/);
    assert.match(prompt, /欧滴/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Personal Agent minimal closed loop across Web + Channels + isolation + concurrency', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pa-test-'));
  try {
    const fakeSessions = createFakeSessions();
    const publishedProjects: string[] = [];
    const deploy: ChannelDeployPort = {
      async publishProject(_owner, input) {
        publishedProjects.push(`${input.targetKind}:${input.projectId}`);
        return {
          status: 'published',
          url: `https://live.example.com/${input.targetKind}/${input.projectId}`,
          targetKind: input.targetKind,
          projectId: input.projectId,
        };
      },
      async stopPublication(_owner, input) {
        return { status: 'stopped', targetKind: input.targetKind, projectId: input.projectId };
      },
      async getPublicationStatus(_owner, input) {
        return { status: 'not_published', targetKind: input.targetKind, projectId: input.projectId };
      },
    };

    const paStore = createLocalPersonalAgentStore(tmpDir);
    const paRuntime = createPersonalAgentRuntime({
      store: paStore,
      sessions: fakeSessions.port,
      deploy,
      publicOrigin: 'https://studio.example.com',
    });

    // 1. Web turn: /sessions lists existing SuperAgentChat sessions.
    const t1 = await paRuntime.handleTurn(OWNER, { text: '/sessions' }, { kind: 'web' });
    assert.ok(t1.assistantMessage.text.includes('Retro Space Shooter'));
    assert.ok(t1.assistantMessage.text.includes('Product Launch Teaser'));
    assert.equal(t1.assistantMessage.toolCalls?.[0]?.name, 'sessions_list');

    // 2. Feishu channel DM turn: inspects session #1 in the same single thread.
    const t2 = await paRuntime.channelPort.handleChannelTurn(OWNER, {
      channelId: 'ch-feishu',
      channelName: 'Work Feishu',
      platform: 'feishu',
      senderId: 'owner-feishu',
      text: '查看会话 #1',
      paidGenerationPolicy: 'auto',
      allowWebDeploy: true,
      requireDeployApproval: false,
    });
    assert.equal(t2.title, 'Retro Space Shooter');
    assert.ok(t2.text.includes('Added boss wave'));
    assert.ok(t2.links.some((l) => l.internalPath === '/agent/chat-game-1'));

    // 3. WeChat channel DM turn: saves bounded white-box memory & enforces 1500 char cap.
    const t3 = await paRuntime.channelPort.handleChannelTurn(OWNER, {
      channelId: 'ch-wechat',
      channelName: 'Personal WeChat',
      platform: 'wechat',
      senderId: 'owner-wechat',
      text: '/remember tone=concise Chinese',
      paidGenerationPolicy: 'auto',
      allowWebDeploy: true,
      requireDeployApproval: false,
    });
    assert.equal(t3.title, 'Remembered');

    await assert.rejects(
      () => paStore.upsertMemory(OWNER, { scope: 'user_profile', key: 'huge', content: 'x'.repeat(1600) }),
      /budget/,
    );

    // 4. Telegram channel DM turn: spawns isolated worker with frozen memory snapshot.
    const t4 = await paRuntime.channelPort.handleChannelTurn(OWNER, {
      channelId: 'ch-tg',
      channelName: 'Mobile TG',
      platform: 'telegram',
      senderId: 'owner-tg',
      text: 'Build a cyber racing game',
      paidGenerationPolicy: 'auto',
      allowWebDeploy: true,
      requireDeployApproval: false,
    });
    assert.ok(t4.activeWorkerChatId?.startsWith('chat-new-'));
    const injected = fakeSessions.hiddenInstructionsSeen.at(-1) ?? '';
    assert.ok(injected.includes('<personal_agent_memory>'));
    assert.ok(injected.includes('tone: concise Chinese'));

    // 5. Slack channel DM turn: /approve resolves waiting approval on video session.
    const t5 = await paRuntime.channelPort.handleChannelTurn(OWNER, {
      channelId: 'ch-slack',
      channelName: 'Team Slack',
      platform: 'slack',
      senderId: 'owner-slack',
      text: '/approve',
      paidGenerationPolicy: 'auto',
      allowWebDeploy: true,
      requireDeployApproval: false,
    });
    assert.equal(t5.title, 'Approval granted');
    assert.equal(fakeSessions.details.get('chat-video-2')?.pendingApprovalCount, 0);

    // 6. Web turn: /deploy publishes the focused new game session.
    const t6 = await paRuntime.handleTurn(OWNER, { text: '/deploy' }, { kind: 'web' });
    assert.equal(t6.assistantMessage.title, 'Published live');
    assert.ok(publishedProjects.some((p) => p.startsWith('game:proj-new-')));

    // 7. Verify single-thread continuity across Web + Feishu + WeChat + Telegram + Slack.
    const state = await paRuntime.getState(OWNER);
    const platforms = new Set(state.messages.map((m) => m.source.platform).filter(Boolean));
    assert.deepEqual([...platforms].sort(), ['feishu', 'slack', 'telegram', 'wechat']);

    // 8. Collaborator isolation & group chat isolation through ChannelRouter.
    const cipher = new ChannelCredentialCipher({
      AUTH_MODE: 'dev',
      ALLOW_INSECURE_DEV_AUTH: true,
      NODE_ENV: 'development',
    });
    const chStore = createLocalChannelStore(tmpDir, cipher);
    const ch = await chStore.create({
      id: '22222222-2222-4222-8222-222222222222',
      workspaceId: OWNER.workspaceId,
      ownerId: OWNER.ownerId,
      platform: 'feishu',
      name: 'Isolation Bot',
      enabled: true,
      transport: 'webhook',
      config: {
        accessPolicy: 'pairing',
        allowedSenders: ['owner-1'],
        collaboratorSenders: [],
        routingMode: 'personal_agent',
        groupRequireMention: true,
        paidGenerationPolicy: 'auto',
        allowWebDeploy: true,
        requireDeployApproval: false,
      },
      credentials: { appId: 'cli_1', appSecret: 'sec_1' },
      webhookSecretHash: null,
      botIdentity: null,
    });

    const sentReplies: OutboundChannelMessage[] = [];
    const directRunnerCalls: string[] = [];
    const fakeAdapter: ChannelAdapter = {
      platform: 'feishu',
      async testConnection() { return { ok: true }; },
      async sendMessage(_ch, msg) { sentReplies.push(msg); },
    };
    const directRunner: ChannelSuperAgentRunner = {
      async runTurn(_o, input) {
        directRunnerCalls.push(input.text);
        return { chatId: 'isolated-chat', state: 'idle', assistantText: 'Isolated reply', artifacts: [], approvals: [] };
      },
      async stopTurn() {},
      async answerApproval() { return { chatId: 'isolated-chat', state: 'idle', assistantText: '', artifacts: [], approvals: [] }; },
      async getChat() { return null; },
    };

    const router = createChannelRouter({
      store: chStore,
      coordinator: createLocalChannelCoordinator(),
      runner: directRunner,
      deploy,
      personalAgent: paRuntime.channelPort,
      publicOrigin: 'https://studio.example.com',
    });

    const ownerEvent = (id: string, text: string, chatType: 'dm' | 'group' = 'dm', senderId = 'owner-1'): InboundChannelEvent => ({
      eventId: id,
      chatId: 'ext-chat',
      chatType,
      threadKey: `${senderId}:ext-chat`,
      senderId,
      text,
      isMentioned: true,
      receivedAt: new Date().toISOString(),
    });

    // Owner generates an invite code via /invite (stays on channel layer).
    const inviteRes = await router.handleInbound(ch, ownerEvent('ev-inv', '/invite guest'), { adapter: fakeAdapter });
    const codeMatch = /invite code:\s*([A-Z0-9]+)/.exec(inviteRes.replies[0]?.text ?? '');
    assert.ok(codeMatch);

    // Collaborator redeems invite code -> added to collaboratorSenders.
    await router.handleInbound(ch, ownerEvent('ev-join', `/join ${codeMatch![1]}`, 'dm', 'guest-9'), { adapter: fakeAdapter });
    const refreshedCh = await chStore.getByOwner(OWNER, ch.id);
    assert.ok(refreshedCh);
    assert.ok(refreshedCh!.config.collaboratorSenders?.includes('guest-9'));

    const messagesBeforeCollab = (await paRuntime.getState(OWNER)).messages.length;

    // Collaborator DM MUST stay on isolated direct_session runner, NEVER touching Personal Agent!
    await router.handleInbound(refreshedCh!, ownerEvent('ev-guest', '/sessions', 'dm', 'guest-9'), { adapter: fakeAdapter });
    // Group chat MUST also stay isolated from Personal Agent!
    await router.handleInbound(refreshedCh!, ownerEvent('ev-grp', 'hello group', 'group', 'owner-1'), { adapter: fakeAdapter });
    assert.ok(directRunnerCalls.includes('hello group'));
    const messagesAfterCollab = (await paRuntime.getState(OWNER)).messages.length;
    assert.equal(messagesAfterCollab, messagesBeforeCollab);

    // 9. Concurrency serialization test: 3 overlapping turns produce all 6 messages without loss.
    const countBefore = messagesAfterCollab;
    await Promise.all([
      paRuntime.handleTurn(OWNER, { text: '/sessions' }, { kind: 'web' }),
      paRuntime.channelPort.handleChannelTurn(OWNER, {
        channelId: 'ch-f',
        channelName: 'Feishu',
        platform: 'feishu',
        senderId: 'owner-1',
        text: '/memory',
        paidGenerationPolicy: 'auto',
        allowWebDeploy: true,
        requireDeployApproval: false,
      }),
      paRuntime.channelPort.handleChannelTurn(OWNER, {
        channelId: 'ch-t',
        channelName: 'Telegram',
        platform: 'telegram',
        senderId: 'owner-1',
        text: '/help',
        paidGenerationPolicy: 'auto',
        allowWebDeploy: true,
        requireDeployApproval: false,
      }),
    ]);
    assert.equal((await paRuntime.getState(OWNER)).messages.length, countBefore + 6);

    // 10. Hono HTTP API route contract test.
    const app = createPersonalAgentRoutes({
      runtime: paRuntime,
      auth: async (c, next) => {
        const auth: AuthContext = {
          workspaceId: OWNER.workspaceId,
          userId: OWNER.ownerId,
          role: 'owner',
          scopes: ['projects:read', 'projects:write'],
          authMode: 'dev',
          authMethod: 'dev_bypass',
          entry: 'web',
          effectiveWriteAccess: 'writable',
        };
        c.set('auth', auth);
        await next();
      },
    });

    const getRes = await app.request('/');
    assert.equal(getRes.status, 200);
    const snap = await getRes.json() as PersonalAgentStateSnapshot;
    assert.ok(snap.sessions.length >= 2);

    const patchRes = await app.request('/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Atlas' }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal(((await patchRes.json()) as PersonalAgentStateSnapshot).profile.name, 'Atlas');

    const memRes = await app.request('/memories', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'working_memory', key: 'sprint', content: 'Launch Friday' }),
    });
    assert.equal(memRes.status, 200);
    const afterMem = await memRes.json() as PersonalAgentStateSnapshot;
    const saved = afterMem.memories.find((m) => m.key === 'sprint');
    assert.ok(saved);

    const delRes = await app.request(`/memories/${saved!.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal(((await delRes.json()) as PersonalAgentStateSnapshot).memories.some((m) => m.key === 'sprint'), false);

    const actionRes = await app.request('/sessions/chat-game-1/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'focus' }),
    });
    assert.equal(actionRes.status, 200);
    assert.equal(((await actionRes.json()) as PersonalAgentStateSnapshot).profile.activeWorkerChatId, 'chat-game-1');

    // 11. Paused toggle & activities HTTP route.
    const pauseRes = await app.request('/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(pauseRes.status, 200);
    assert.equal(((await pauseRes.json()) as PersonalAgentStateSnapshot).profile.paused, true);

    const resumeRes = await app.request('/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: false }),
    });
    assert.equal(resumeRes.status, 200);
    assert.equal(((await resumeRes.json()) as PersonalAgentStateSnapshot).profile.paused, false);

    const actsRes = await app.request('/activities');
    assert.equal(actsRes.status, 200);
    const actsPayload = await actsRes.json() as { activities: Array<{ kind: string; status: string }> };
    assert.ok(actsPayload.activities.length >= 1);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Personal Agent auto-extracts bilingual memory and dispatches async tasks without blocking thread', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pa-dot-v2-'));
  try {
    const fakeSessions = createFakeSessions();
    const settledCallbacks: Array<(result: ChannelSuperAgentTurnResult | null, err?: Error) => Promise<void>> = [];
    let asyncDispatched = 0;

    fakeSessions.port.startAsyncSession = async (_owner, input, onSettled) => {
      asyncDispatched += 1;
      const chatId = `chat-async-${asyncDispatched}`;
      const detail: ManagedSessionDetail = {
        chatId,
        title: input.title,
        state: 'running',
        updatedAt: new Date().toISOString(),
        messageCount: 1,
        artifactCount: 0,
        pendingApprovalCount: 0,
        previewText: input.text,
        digest: `- User: ${input.text}`,
        artifacts: [],
        approvals: [],
      };
      fakeSessions.details.set(chatId, detail);
      settledCallbacks.push(async (res, err) => {
        detail.state = err ? 'failed' : (res?.state ?? 'idle');
        await onSettled(res, err);
      });
      return { chatId, title: input.title };
    };

    const paStore = createLocalPersonalAgentStore(tmpDir);
    const paRuntime = createPersonalAgentRuntime({
      store: paStore,
      sessions: fakeSessions.port,
      publicOrigin: 'https://studio.example.com',
    });

    // 1. Natural Chinese preference turn -> auto-extracted memory, NO task spawned.
    await paRuntime.handleTurn(OWNER, { text: '我喜欢简洁的中文回复' }, { kind: 'web' });
    const afterZh = await paRuntime.getState(OWNER);
    assert.equal(asyncDispatched, 0);
    assert.ok(afterZh.memories.some((m) => m.origin === 'auto' && m.content.includes('简洁')));
    assert.ok(afterZh.activities.some((a) => a.kind === 'memory'));

    // 2. Natural English focus note -> auto-extracted memory, NO task spawned.
    await paRuntime.handleTurn(OWNER, { text: "I'm working on the arcade demo" }, { kind: 'web' });
    const afterEn = await paRuntime.getState(OWNER);
    assert.equal(asyncDispatched, 0);
    assert.ok(afterEn.memories.some((m) => m.origin === 'auto' && m.content.toLowerCase().includes('arcade demo')));

    // 3. Creative request -> starts async task immediately and unlocks thread for follow-up chat.
    const taskTurn = await paRuntime.handleTurn(OWNER, { text: 'Build a neon platformer game' }, { kind: 'web' });
    assert.equal(asyncDispatched, 1);
    assert.ok(taskTurn.state.activities.some((a) => a.kind === 'task' && a.status === 'in_progress'));

    // Follow-up conversation while task is still running works without blocking.
    const chatWhileRunning = await paRuntime.handleTurn(OWNER, { text: '谢谢，顺便聊聊进度' }, { kind: 'web' });
    assert.equal(chatWhileRunning.assistantMessage.role, 'assistant');

    // 4. Async task finishes -> activity transitions to completed and appends an event message.
    await settledCallbacks[0]!({
      chatId: 'chat-async-1',
      state: 'idle',
      assistantText: 'Neon platformer is ready to preview.',
      artifacts: [{ id: 'art-async-1', kind: 'game-project', title: 'Neon Platformer', projectId: 'proj-async-1' }],
      approvals: [],
    });

    const finalState = await paRuntime.getState(OWNER);
    const taskActivity = finalState.activities.find((a) => a.chatId === 'chat-async-1' && a.kind === 'task');
    assert.equal(taskActivity?.status, 'completed');
    assert.ok(finalState.messages.some((m) => m.role === 'event' && m.text.includes('Neon platformer is ready')));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Personal Agent v3 schedules, proactive briefs, memory digest, persona injection, and cadence math', async () => {
  // Deterministic cadence math
  const base = new Date('2026-12-19T12:00:00.000Z');
  assert.equal(computeNextRunAt('once', base, true), '2026-12-19T12:10:00.000Z');
  assert.equal(computeNextRunAt('once', base, false), null);
  assert.equal(computeNextRunAt('hourly', base, false), '2026-12-19T13:00:00.000Z');
  assert.equal(computeNextRunAt('daily', base, false), '2026-12-20T12:00:00.000Z');
  assert.equal(computeNextRunAt('weekly', base, false), '2026-12-26T12:00:00.000Z');

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pa-muse-v3-'));
  try {
    const fakeSessions = createFakeSessions();
    const paStore = createLocalPersonalAgentStore(tmpDir);
    const paRuntime = createPersonalAgentRuntime({
      store: paStore,
      sessions: fakeSessions.port,
      publicOrigin: 'https://studio.example.com',
    });

    // Natural-language persona & schedule commands
    await paRuntime.handleTurn(OWNER, { text: '/persona Always speak like a concise game director.' }, { kind: 'web' });
    await paRuntime.handleTurn(OWNER, { text: '每天帮我汇总创作进度' }, { kind: 'web' });

    const afterNl = await paRuntime.getState(OWNER);
    assert.equal(afterNl.profile.persona, 'Always speak like a concise game director.');
    assert.equal(afterNl.schedules.length, 1);
    assert.equal(afterNl.schedules[0]?.cadence, 'daily');
    assert.ok(afterNl.briefs.length >= 1);
    assert.ok(afterNl.memoryDigest.includes('Retro Space Shooter'));
    assert.equal(afterNl.workspaceSummary.activeSessions, 2);
    assert.equal(afterNl.workspaceSummary.pendingApprovals, 1);
    assert.equal(afterNl.workspaceSummary.activeSchedules, 1);

    // HTTP routes for schedules & brief feedback
    const app = createPersonalAgentRoutes({
      runtime: paRuntime,
      auth: async (c, next) => {
        const auth: AuthContext = {
          workspaceId: OWNER.workspaceId,
          userId: OWNER.ownerId,
          role: 'owner',
          scopes: ['projects:read', 'projects:write'],
          authMode: 'dev',
          authMethod: 'dev_bypass',
          entry: 'web',
          effectiveWriteAccess: 'writable',
        };
        c.set('auth', auth);
        await next();
      },
    });

    // Activate recommended preset
    const presetRes = await app.request('/schedules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ presetId: 'daily_creative_brief' }),
    });
    assert.equal(presetRes.status, 201);
    const afterPreset = await presetRes.json() as PersonalAgentStateSnapshot;
    const presetSchedule = afterPreset.schedules.find((s) => s.presetId === 'daily_creative_brief');
    assert.ok(presetSchedule);

    // Run briefing schedule immediately -> produces proactive message & schedule activity
    const runRes = await app.request(`/schedules/${presetSchedule!.id}/run`, { method: 'POST' });
    assert.equal(runRes.status, 200);
    const afterRun = await runRes.json() as PersonalAgentStateSnapshot;
    assert.ok(afterRun.messages.some((m) => m.proactive === true && m.scheduleId === presetSchedule!.id));
    assert.ok(afterRun.activities.some((a) => a.kind === 'schedule' && a.title === presetSchedule!.title));
    assert.equal(afterRun.schedules.find((s) => s.id === presetSchedule!.id)?.runCount, 1);

    // Pause then delete preset schedule
    const pauseRes = await app.request(`/schedules/${presetSchedule!.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'paused' }),
    });
    assert.equal(pauseRes.status, 200);
    assert.equal(((await pauseRes.json()) as PersonalAgentStateSnapshot).schedules.find((s) => s.id === presetSchedule!.id)?.status, 'paused');

    // Create creative_task schedule and run -> injects <personal_agent_persona> into Work Agent hiddenInstructions
    const creativeRes = await app.request('/schedules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Weekly prototype',
        prompt: 'Build a neon puzzle prototype',
        kind: 'creative_task',
        cadence: 'weekly',
      }),
    });
    assert.equal(creativeRes.status, 201);
    const creativeSched = ((await creativeRes.json()) as PersonalAgentStateSnapshot).schedules.find((s) => s.title === 'Weekly prototype');
    assert.ok(creativeSched);
    await app.request(`/schedules/${creativeSched!.id}/run`, { method: 'POST' });
    const injected = fakeSessions.hiddenInstructionsSeen.at(-1) ?? '';
    assert.ok(injected.includes('<personal_agent_persona>'));
    assert.ok(injected.includes('concise game director'));

    // Brief feedback (thumbs up + dismiss)
    const firstBrief = afterRun.briefs[0]!;
    const upRes = await app.request(`/briefs/${firstBrief.id}/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ feedback: 'up' }),
    });
    assert.equal(upRes.status, 200);
    assert.equal(((await upRes.json()) as PersonalAgentStateSnapshot).briefs.find((b) => b.id === firstBrief.id)?.feedback, 'up');

    const dismissRes = await app.request(`/briefs/${firstBrief.id}/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ feedback: 'dismiss' }),
    });
    assert.equal(dismissRes.status, 200);
    assert.equal(((await dismissRes.json()) as PersonalAgentStateSnapshot).briefs.some((b) => b.id === firstBrief.id), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Personal Agent reconciles out-of-band worker states, clears deleted focus, and keeps meta-questions in-thread', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pa-reconcile-'));
  try {
    const fakeSessions = createFakeSessions();
    const paStore = createLocalPersonalAgentStore(tmpDir);
    let spawned = 0;

    fakeSessions.port.startAsyncSession = async (_owner, input) => {
      spawned += 1;
      const chatId = `chat-rec-${spawned}`;
      fakeSessions.details.set(chatId, {
        chatId,
        title: input.title,
        state: 'running',
        updatedAt: new Date().toISOString(),
        messageCount: 1,
        artifactCount: 0,
        pendingApprovalCount: 0,
        previewText: input.text,
        digest: `- User: ${input.text}`,
        artifacts: [],
        approvals: [],
      });
      return { chatId, state: 'running' };
    };

    const paRuntime = createPersonalAgentRuntime({
      store: paStore,
      sessions: fakeSessions.port,
      publicOrigin: 'https://studio.example.com',
    });

    // 1. Meta-question about multi-tasking stays in-thread without spawning a worker session
    const metaTurn = await paRuntime.handleTurn(
      OWNER,
      { text: '诶，你过程中是不是可以执行多个任务啊？' },
      { kind: 'web' },
    );
    assert.equal(spawned, 0);
    assert.ok(metaTurn.assistantMessage.text.includes('并行') || metaTurn.assistantMessage.text.includes('后台'));

    // 2. Real task spawns async worker with in_progress activity
    const taskTurn = await paRuntime.handleTurn(
      OWNER,
      { text: '帮我生成一张霓虹森林海报' },
      { kind: 'web' },
    );
    assert.equal(spawned, 1);
    const chatId = taskTurn.assistantMessage.activeWorkerChatId!;
    assert.ok(chatId);
    assert.equal(taskTurn.state.activities.find((a) => a.chatId === chatId)?.status, 'in_progress');

    // 3. Simulate worker finishing out-of-band without firing onSettled callback
    const detail = fakeSessions.details.get(chatId)!;
    detail.state = 'idle';
    detail.title = 'Neon Forest Poster';
    detail.digest = 'Poster rendered successfully.';
    detail.previewText = 'Poster rendered successfully.';

    const reconciled1 = await paRuntime.getState(OWNER);
    const act1 = reconciled1.activities.find((a) => a.chatId === chatId);
    assert.equal(act1?.status, 'completed');
    assert.equal(act1?.title, 'Neon Forest Poster');
    const eventMsgs1 = reconciled1.messages.filter((m) => m.role === 'event' && m.source.workerChatId === chatId);
    assert.equal(eventMsgs1.length, 1);
    assert.ok(eventMsgs1[0]!.text.includes('Poster rendered successfully.'));

    // Calling getState() again must NOT duplicate the back-filled event message
    const reconciled2 = await paRuntime.getState(OWNER);
    const eventMsgs2 = reconciled2.messages.filter((m) => m.role === 'event' && m.source.workerChatId === chatId);
    assert.equal(eventMsgs2.length, 1);

    // 4. Spawn another task, then delete it from sidebar -> clears activeWorkerChatId and settles activity
    const task2 = await paRuntime.handleTurn(OWNER, { text: '帮我做一个复古小游戏' }, { kind: 'web' });
    const chat2 = task2.assistantMessage.activeWorkerChatId!;
    assert.equal(task2.state.profile.activeWorkerChatId, chat2);
    fakeSessions.details.delete(chat2);

    const afterDelete = await paRuntime.getState(OWNER);
    assert.equal(afterDelete.profile.activeWorkerChatId, null);
    assert.equal(afterDelete.activities.find((a) => a.chatId === chat2)?.status, 'completed');
    assert.equal(afterDelete.activities.find((a) => a.chatId === chat2)?.summary, 'Session removed.');
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Personal Agent delivers completed results + binary media back to originating bot channels and dryRun returns synchronously', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pa-channel-results-'));
  try {
    const fakeSessions = createFakeSessions();
    const pendingSettle: Array<() => Promise<void>> = [];
    const assetId = '7fed9f14-fe4b-4a63-a16b-fca5f95da858';
    const versionId = '5d16676e-b0cf-45de-8f50-8c67155e54a3';

    fakeSessions.port.startAsyncSession = async (_owner, input, onSettled) => {
      const chatId = `chat-ch-async-${pendingSettle.length + 1}`;
      fakeSessions.details.set(chatId, {
        chatId,
        title: input.title,
        state: 'running',
        updatedAt: new Date().toISOString(),
        messageCount: 1,
        artifactCount: 0,
        pendingApprovalCount: 0,
        previewText: input.text,
        digest: '',
        artifacts: [],
        approvals: [],
      });
      pendingSettle.push(async () => {
        const detail = fakeSessions.details.get(chatId)!;
        detail.state = 'idle';
        detail.artifactCount = 1;
        await onSettled({
          chatId,
          state: 'idle',
          assistantText: `给你生成了《小橘猫的海风》\n\n[下载原图](/motion-api/assets/${assetId}/versions/${versionId}/file?download=1)`,
          artifacts: [
            {
              id: 'art-cat-1',
              kind: 'asset-image',
              title: '小橘猫的海风',
              assetId,
              versionId,
              mimeType: 'image/png',
            },
          ],
          approvals: [],
        });
      });
      return { chatId, state: 'running' };
    };

    const origCreate = fakeSessions.port.createAndRunSession;
    fakeSessions.port.createAndRunSession = async (owner, input) => {
      const res = await origCreate(owner, input);
      return {
        ...res,
        assistantText: `Done synchronously: ${input.text}`,
        artifacts: [
          {
            id: 'art-sync-1',
            kind: 'asset-image',
            title: 'Sync Image',
            assetId,
            versionId,
            mimeType: 'image/png',
          },
        ],
      };
    };

    const paStore = createLocalPersonalAgentStore(tmpDir);
    const paRuntime = createPersonalAgentRuntime({
      store: paStore,
      sessions: fakeSessions.port,
      publicOrigin: 'https://studio.example.com',
    });

    const cipher = new ChannelCredentialCipher({
      CHANNEL_CREDENTIAL_ENCRYPTION_KEY: 'a'.repeat(64),
      AUTH_MODE: 'dev',
      ALLOW_INSECURE_DEV_AUTH: true,
      NODE_ENV: 'test',
    });
    const channelStore = createLocalChannelStore(tmpDir, cipher);
    const decrypted = await channelStore.create({
      id: 'ch-tg-owner',
      workspaceId: OWNER.workspaceId,
      ownerId: OWNER.ownerId,
      platform: 'telegram',
      name: 'Owner TG',
      enabled: true,
      transport: 'polling',
      config: {
        accessPolicy: 'allowlist',
        allowedSenders: ['owner-tg'],
        collaboratorSenders: [],
        routingMode: 'personal_agent',
        groupRequireMention: true,
        paidGenerationPolicy: 'auto',
        allowWebDeploy: true,
        requireDeployApproval: false,
      },
      credentials: { botToken: '123:test' },
      webhookSecretHash: null,
      botIdentity: null,
    });

    const sentMessages: OutboundChannelMessage[] = [];
    const fakeAdapter: ChannelAdapter = {
      platform: 'telegram',
      async testConnection() { return { ok: true }; },
      async sendMessage(_ch, msg) { sentMessages.push(msg); },
    };

    const fakeRunner: ChannelSuperAgentRunner = {
      async runTurn() { throw new Error('Should route via Personal Agent'); },
      async stopTurn() {},
      async answerApproval() { throw new Error('unused'); },
      async getChat() { return null; },
      async readArtifactBytes(_owner, _chatId, art) {
        if (art.assetId === assetId && art.versionId === versionId) {
          return { bytes: Buffer.from([137, 80, 78, 71]), mimeType: 'image/png', filename: 'cat.png' };
        }
        return null;
      },
    };

    const router = createChannelRouter({
      store: channelStore,
      coordinator: createLocalChannelCoordinator(),
      runner: fakeRunner,
      deploy: {
        async publishProject(_o, i) { return { status: 'not_published', targetKind: i.targetKind, projectId: i.projectId }; },
        async stopPublication(_o, i) { return { status: 'stopped', targetKind: i.targetKind, projectId: i.projectId }; },
        async getPublicationStatus(_o, i) { return { status: 'not_published', targetKind: i.targetKind, projectId: i.projectId }; },
      },
      collaboration: {
        async createInvite() { return { code: 'TEST1234', expiresAt: new Date(Date.now() + 60_000).toISOString(), joinCommand: '/join TEST1234' }; },
      },
      personalAgent: paRuntime.channelPort,
      publicOrigin: 'https://studio.example.com',
    });

    const inboundEvent: InboundChannelEvent = {
      eventId: 'evt-cat-1',
      platform: 'telegram',
      chatId: 'dm-owner',
      chatType: 'dm',
      threadKey: 'dm-owner',
      senderId: 'owner-tg',
      senderName: 'Owner',
      text: '帮我简单生成一张海边小橘猫',
      isMentioned: true,
      messageId: 'msg-1',
    };

    // 1. Live channel DM dispatches async, then pushes completion + absolute link + binary image back!
    const liveRes = await router.handleInbound(decrypted, inboundEvent, { dryRun: false, adapter: fakeAdapter });
    assert.equal(liveRes.handled, true);
    assert.equal(pendingSettle.length, 1);
    assert.equal(sentMessages.length, 1); // Initial ack

    await pendingSettle[0]!();
    assert.equal(sentMessages.length, 2);
    const completion = sentMessages[1]!;
    assert.ok(completion.text.includes('https://studio.example.com/motion-api/assets/'));
    assert.ok(completion.links?.some((l) => l.url.includes(`/motion-api/assets/${assetId}/versions/${versionId}/file?download=1`)));
    assert.equal(completion.media?.length, 1);
    assert.equal(completion.media?.[0]?.mimeType, 'image/png');
    assert.equal(completion.media?.[0]?.filename, 'cat.png');

    // Persisted Odi timeline event also carries structured artifacts
    const state = await paRuntime.getState(OWNER);
    const eventMsg = state.messages.find((m) => m.role === 'event' && m.title?.includes('Finished'));
    assert.ok(eventMsg?.artifacts && eventMsg.artifacts.length === 1);
    assert.equal(eventMsg!.artifacts![0]!.assetId, assetId);

    // 2. Simulator dryRun returns synchronously with a side-effect-free preview (no worker dispatch or archive write)
    const msgCountBeforeDry = state.messages.length;
    const dryRes = await router.handleInbound(decrypted, { ...inboundEvent, eventId: 'evt-dry-2', messageId: 'msg-2' }, { dryRun: true, adapter: fakeAdapter });
    assert.equal(dryRes.handled, true);
    assert.match(dryRes.replies[0]?.text ?? '', /\[Dry Run\]/);
    assert.equal((await paRuntime.getState(OWNER)).messages.length, msgCountBeforeDry);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Odi Brain answers conversational Q&A directly without spawning Work Agent sessions', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'odi-brain-qa-'));
  try {
    const store = createLocalPersonalAgentStore(tmpDir);
    await store.updateProfile(OWNER, { persona: 'Warm, concise creative companion.' });
    await store.upsertMemory(OWNER, { scope: 'user_profile', key: 'style', content: 'Cozy pastel' });
    const fake = createFakeSessions();
    let seenInstructions = '';
    let seenContext = '';
    let brainCalls = 0;
    const brain: PersonalAgentBrainPort = {
      async runTurn(req) {
        brainCalls += 1;
        seenInstructions = req.instructions;
        seenContext = req.contextBlock;
        return {
          text: '当然可以！我可以同时协调多个后台 Work Agent 并行执行任务，你随时可以继续和我聊创意。',
          provider: 'mock',
          model: 'mock-brain',
        };
      },
    };
    const runtime = createPersonalAgentRuntime({
      store,
      sessions: fake.port,
      publicOrigin: 'http://127.0.0.1:4173',
      brain,
    });

    const initialCount = (await fake.port.listSessions(OWNER)).length;
    const res = await runtime.handleTurn(OWNER, {
      text: '诶，你过程中是不是可以执行多个任务啊？顺便给我两个治愈系小游戏方向',
    });

    assert.equal(brainCalls, 1);
    assert.ok(seenInstructions.includes('Warm, concise creative companion.'));
    assert.ok(seenContext.includes('Cozy pastel'));
    assert.ok(seenContext.includes('Retro Space Shooter'));
    assert.ok(res.assistantMessage.text.includes('同时协调多个后台'));
    assert.equal((await fake.port.listSessions(OWNER)).length, initialCount);

    // Explicit /slash command bypasses Brain completely for instant deterministic execution.
    const slashRes = await runtime.handleTurn(OWNER, { text: '/sessions' });
    assert.equal(brainCalls, 1);
    assert.ok(slashRes.assistantMessage.toolCalls?.some((c) => c.name === 'sessions_list'));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Odi Brain executes multi-tool turn (memory_remember + sessions_list + workspace_publish)', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'odi-brain-multitool-'));
  try {
    const store = createLocalPersonalAgentStore(tmpDir);
    const fake = createFakeSessions();
    let publishedCount = 0;
    const deploy: ChannelDeployPort = {
      async publishProject(_owner, input) {
        publishedCount += 1;
        return {
          status: 'published',
          targetKind: input.targetKind,
          projectId: input.projectId,
          url: `https://live.example.com/${input.projectId}`,
        };
      },
      async stopPublication(_owner, input) {
        return { status: 'stopped', targetKind: input.targetKind, projectId: input.projectId };
      },
      async getPublicationStatus(_owner, input) {
        return { status: 'not_published', targetKind: input.targetKind, projectId: input.projectId };
      },
    };
    const brain: PersonalAgentBrainPort = {
      async runTurn(req) {
        const memRes = await req.executeTool('memory_remember', {
          scope: 'user_profile',
          key: 'aesthetic',
          content: 'Minimalist Nordic',
        });
        assert.equal(memRes.ok, true);
        const listRes = await req.executeTool('sessions_list', {});
        assert.equal(listRes.ok, true);
        const pubRes = await req.executeTool('workspace_publish', { target: '#1', targetKind: 'game' });
        assert.equal(pubRes.ok, true);
        return {
          text: '已记住你喜欢极简北欧风，并帮你把 Retro Space Shooter 发布上线了！',
          provider: 'mock',
        };
      },
    };
    const runtime = createPersonalAgentRuntime({
      store,
      sessions: fake.port,
      deploy,
      publicOrigin: 'http://127.0.0.1:4173',
      brain,
    });

    const res = await runtime.handleTurn(OWNER, {
      text: '记住我喜欢极简北欧风，然后查一下任务并把第一个游戏发布上线',
    });

    assert.equal(publishedCount, 1);
    assert.ok(res.state.memories.some((m) => m.key === 'aesthetic' && m.content === 'Minimalist Nordic'));
    assert.ok(res.state.activities.some((a) => a.kind === 'memory'));
    assert.ok(res.state.activities.some((a) => a.kind === 'publish'));
    assert.ok(res.assistantMessage.links?.some((l) => l.url.startsWith('https://live.example.com/')));
    assert.equal(res.assistantMessage.toolCalls?.length, 3);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Odi Brain dispatches async Work Agent from channel and pushes completion back via onAsyncResult', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'odi-brain-dispatch-'));
  try {
    const store = createLocalPersonalAgentStore(tmpDir);
    const fake = createFakeSessions();
    const assetId = 'asset-odi-99';
    const versionId = 'ver-odi-99';
    const pendingSettlers: Array<() => Promise<void>> = [];
    const sessionsWithAsync: PersonalAgentSessionsPort = {
      ...fake.port,
      async startAsyncSession(_owner, input, onSettled) {
        const chatId = 'chat-brain-async-1';
        pendingSettlers.push(async () => {
          await onSettled({
            chatId,
            state: 'idle',
            assistantText: `Finished poster for: ${input.text}`,
            artifacts: [{
              id: 'art-poster',
              kind: 'asset-image',
              title: 'Nordic Poster',
              assetId,
              versionId,
              mimeType: 'image/png',
            }],
            approvals: [],
          });
        });
        return { chatId, state: 'running' };
      },
    };
    const brain: PersonalAgentBrainPort = {
      async runTurn(req) {
        const dispatched = await req.executeTool('sessions_dispatch', {
          mode: 'new',
          title: 'Nordic Poster',
          prompt: 'Design a minimalist Nordic coffee poster',
        });
        assert.equal(dispatched.ok, true);
        assert.equal((dispatched.output as { mode?: string }).mode, 'started_in_background');
        return {
          text: '已经在后台为你开始制作极简北欧咖啡海报啦，完成后会马上推送给你。',
          provider: 'mock',
        };
      },
    };
    const runtime = createPersonalAgentRuntime({
      store,
      sessions: sessionsWithAsync,
      publicOrigin: 'https://studio.example.com',
      brain,
    });

    const pushed: Array<{ text: string; artifacts?: unknown[]; links: Array<{ url: string }> }> = [];
    const turn = await runtime.channelPort.handleChannelTurn(OWNER, {
      channelId: 'ch-feishu',
      channelName: 'Feishu',
      platform: 'feishu',
      senderId: 'user-1',
      text: '帮我设计一张北欧咖啡海报',
      paidGenerationPolicy: 'auto',
      allowWebDeploy: true,
      requireDeployApproval: false,
      waitForResult: false,
      async onAsyncResult(res) {
        pushed.push(res);
      },
    });

    assert.ok(turn.text.includes('后台'));
    assert.equal(pendingSettlers.length, 1);
    assert.equal(pushed.length, 0);

    await pendingSettlers[0]!();
    assert.equal(pushed.length, 1);
    assert.ok(pushed[0]!.text.includes('Finished poster'));
    assert.equal(pushed[0]!.artifacts?.length, 1);
    assert.ok(pushed[0]!.links.some((l) => l.url.includes(`/motion-api/assets/${assetId}/versions/${versionId}/file?download=1`)));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Odi Brain falls back cleanly to deterministic routing when Brain returns null or throws', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'odi-brain-fallback-'));
  try {
    const store = createLocalPersonalAgentStore(tmpDir);
    const fake = createFakeSessions();
    let mode: 'null' | 'throw' = 'null';
    const brain: PersonalAgentBrainPort = {
      async runTurn() {
        if (mode === 'throw') throw new Error('Simulated LLM outage');
        return null;
      },
    };
    const runtime = createPersonalAgentRuntime({
      store,
      sessions: fake.port,
      publicOrigin: 'http://127.0.0.1:4173',
      brain,
    });

    const r1 = await runtime.handleTurn(OWNER, { text: '我的任务' });
    assert.ok(r1.assistantMessage.toolCalls?.some((c) => c.name === 'sessions_list'));

    mode = 'throw';
    const r2 = await runtime.handleTurn(OWNER, { text: 'list my sessions' });
    assert.ok(r2.assistantMessage.toolCalls?.some((c) => c.name === 'sessions_list'));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('createHttpLlmBrainPort runs multi-step OpenAI-compatible tool-calling loop', async () => {
  const requests: Array<{ url: string; body: any }> = [];
  let callIndex = 0;
  const mockFetch = (async (url: string | URL, init?: RequestInit) => {
    const parsedBody = JSON.parse(String(init?.body ?? '{}'));
    requests.push({ url: String(url), body: parsedBody });
    callIndex += 1;
    if (callIndex === 1) {
      return new Response(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{
              id: 'call_1',
              type: 'function',
              function: { name: 'sessions_list', arguments: '{}' },
            }],
          },
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant',
          content: 'Found 2 active Work Agent sessions.',
        },
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;

  const port = createHttpLlmBrainPort(() => ({
    provider: 'openai',
    protocol: 'openai',
    baseUrl: 'https://llm.example.com/v1',
    apiKey: 'test-key',
    model: 'gpt-4.1-mini',
  }), mockFetch);

  const executed: string[] = [];
  const res = await port.runTurn({
    owner: OWNER,
    instructions: 'You are Odi.',
    contextBlock: 'No extra context.',
    history: [],
    userText: 'How many sessions do I have?',
    tools: [{ name: 'sessions_list', description: 'List sessions', inputSchema: { type: 'object', properties: {} } }],
    async executeTool(name) {
      executed.push(name);
      return { ok: true, output: { count: 2 } };
    },
  });

  assert.equal(res?.text, 'Found 2 active Work Agent sessions.');
  assert.deepEqual(executed, ['sessions_list']);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.url, 'https://llm.example.com/v1/chat/completions');
  const toolMsg = requests[1]!.body.messages.find((m: any) => m.role === 'tool');
  assert.equal(toolMsg?.tool_call_id, 'call_1');
  assert.ok(toolMsg?.content.includes('"count":2'));
});

test('persists Tapback reactions and quoted replyTo context on turns', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pa-im-reactions-'));
  try {
    const fakeSessions = createFakeSessions();
    const paStore = createLocalPersonalAgentStore(tmpDir);
    let capturedBrainUserText = '';
    const paRuntime = createPersonalAgentRuntime({
      store: paStore,
      sessions: fakeSessions.port,
      publicOrigin: 'https://studio.example.com',
      brain: {
        async runTurn(input) {
          capturedBrainUserText = input.userText;
          return { text: 'Happy to elaborate on that idea!' };
        },
      },
    });
    const app = createPersonalAgentRoutes({
      runtime: paRuntime,
      auth: async (c, next) => {
        const auth: AuthContext = {
          workspaceId: OWNER.workspaceId,
          userId: OWNER.ownerId,
          role: 'owner',
          scopes: ['projects:read', 'projects:write'],
          authMode: 'dev',
          authMethod: 'dev_bypass',
          entry: 'web',
          effectiveWriteAccess: 'writable',
        };
        c.set('auth', auth);
        await next();
      },
    });

    const firstTurnRes = await app.request('/turns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Suggest a cozy theme' }),
    });
    assert.equal(firstTurnRes.status, 200);
    const firstTurn = await firstTurnRes.json() as { assistantMessage: { id: string } };
    const assistantMsgId = firstTurn.assistantMessage.id;

    // Add reaction via HTTP route
    const addReactRes = await app.request(`/messages/${assistantMsgId}/reactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emoji: '👍' }),
    });
    assert.equal(addReactRes.status, 200);
    const afterAdd = await addReactRes.json() as PersonalAgentStateSnapshot;
    const reactedMsg = afterAdd.messages.find((m) => m.id === assistantMsgId);
    assert.equal(reactedMsg?.reactions?.length, 1);
    assert.equal(reactedMsg?.reactions?.[0]?.emoji, '👍');
    assert.equal(reactedMsg?.reactions?.[0]?.by, 'user');

    // Toggle same reaction off
    const removeReactRes = await app.request(`/messages/${assistantMsgId}/reactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emoji: '👍' }),
    });
    assert.equal(removeReactRes.status, 200);
    const afterRemove = await removeReactRes.json() as PersonalAgentStateSnapshot;
    const clearedMsg = afterRemove.messages.find((m) => m.id === assistantMsgId);
    assert.equal(clearedMsg?.reactions, undefined);

    // Send a quoted reply turn referencing assistantMsgId
    const replyRes = await app.request('/turns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'Tell me more about the colors',
        replyToMessageId: assistantMsgId,
      }),
    });
    assert.equal(replyRes.status, 200);
    const replyTurn = await replyRes.json() as { userMessage: { text: string; replyTo?: { messageId: string; role: string; preview: string } } };
    assert.equal(replyTurn.userMessage.text, 'Tell me more about the colors');
    assert.equal(replyTurn.userMessage.replyTo?.messageId, assistantMsgId);
    assert.equal(replyTurn.userMessage.replyTo?.role, 'assistant');
    assert.ok(replyTurn.userMessage.replyTo?.preview.includes('Happy to elaborate'));
    assert.ok(capturedBrainUserText.includes('[Replying to earlier assistant message:'));
    assert.ok(capturedBrainUserText.includes('Tell me more about the colors'));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('buildSessionLinks preserves saved links for images, audio, decks, and design projects', () => {
  const links = buildSessionLinks('chat-startup-1', 'https://studio.example.com', [
    {
      kind: 'asset-image',
      title: 'Poster.png',
      assetId: 'asset-img-1',
      versionId: 'ver-1',
    },
    {
      kind: 'asset-audio',
      title: 'Voiceover.mp3',
      assetId: 'asset-aud-1',
      versionId: 'ver-2',
    },
    {
      kind: 'presentation-deck',
      title: 'Pitch Deck.pptx',
      downloadUrl: '/motion-api/assets/deck-1/versions/v1/file?download=1',
    },
    {
      kind: 'design-project',
      title: 'Landing Page',
      projectId: 'proj-web-1',
    },
  ]);

  assert.ok(links.some((l) => l.label === 'Download Poster.png' && l.url.includes('/motion-api/assets/asset-img-1/')));
  assert.ok(links.some((l) => l.label === 'Download Voiceover.mp3' && l.url.includes('/motion-api/assets/asset-aud-1/')));
  assert.ok(links.some((l) => l.label === 'Open Pitch Deck.pptx' && l.url.includes('https://studio.example.com/motion-api/assets/deck-1/')));
  assert.ok(links.some((l) => l.label === 'Preview Landing Page' && l.internalPath === '/design/projects/proj-web-1'));
  assert.ok(links.some((l) => l.label === 'View task' && l.internalPath === '/agent/chat-startup-1'));
});

test('Odi channelPort exposes assistant name and streams progress events for background dispatches', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'odi-channel-progress-'));
  try {
    const store = createLocalPersonalAgentStore(tmpDir);
    const fake = createFakeSessions();
    const pendingSettlers: Array<() => Promise<void>> = [];
    const sessionsWithProgress: PersonalAgentSessionsPort = {
      ...fake.port,
      async startAsyncSession(_owner, input, onSettled, onProgress) {
        await onProgress?.({ step: '正在等待模型渲染出图', phase: 'worker' });
        pendingSettlers.push(async () => {
          await onSettled({
            chatId: 'chat-odi-prog-1',
            state: 'idle',
            assistantText: `Done: ${input.text}`,
            artifacts: [],
            approvals: [],
          });
        });
        return { chatId: 'chat-odi-prog-1', state: 'running' };
      },
    };
    const brain: PersonalAgentBrainPort = {
      async runTurn(req) {
        await req.executeTool('sessions_dispatch', {
          mode: 'new',
          title: 'Cat Illustration',
          prompt: 'Draw an orange cat',
        });
        return { text: '已经在后台开画啦！', provider: 'mock' };
      },
    };
    const runtime = createPersonalAgentRuntime({
      store,
      sessions: sessionsWithProgress,
      publicOrigin: 'https://studio.example.com',
      brain,
    });

    assert.equal(await runtime.channelPort.getAssistantName?.(OWNER), 'Odi');
    await store.updateProfile(OWNER, { name: 'Pip' });
    assert.equal(await runtime.channelPort.getAssistantName?.(OWNER), 'Pip');

    const progressSteps: string[] = [];
    const turn = await runtime.channelPort.handleChannelTurn(OWNER, {
      channelId: 'ch-feishu',
      channelName: 'Feishu',
      platform: 'feishu',
      senderId: 'user-1',
      text: '画一只橘猫',
      paidGenerationPolicy: 'auto',
      allowWebDeploy: true,
      requireDeployApproval: false,
      waitForResult: false,
      onProgress(ev) {
        progressSteps.push(ev.step);
      },
    });

    assert.equal(turn.dispatchedBackground, true);
    assert.ok(progressSteps.some((s) => s.includes('Cat Illustration')));
    assert.ok(progressSteps.some((s) => s.includes('正在等待模型渲染出图')));
    await pendingSettlers[0]!();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('lossless archive rotates messages beyond 200 without dropping history and supports cross-archive pagination, reactions, and replies', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pa-archive-'));
  try {
    const store = createLocalPersonalAgentStore(tmpDir);
    const total = 225;
    for (let i = 1; i <= total; i += 1) {
      await store.appendMessage(OWNER, {
        id: `msg-${String(i).padStart(3, '0')}`,
        role: i % 2 === 1 ? 'user' : 'assistant',
        text: i === 5
          ? '决定采用水彩蓝底橘猫视觉风格，保留暖橙毛发细节。'
          : `Archived conversation turn #${i}`,
        source: i === 5 ? { kind: 'channel', platform: 'feishu', channelName: 'Design Team' } : { kind: 'web' },
        createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
      });
    }

    const counts = await store.countMessages(OWNER);
    assert.equal(counts.total, 225);
    assert.equal(counts.hot, 200);
    assert.equal(counts.archived, 25);

    const archivePath = path.join(tmpDir, 'personal-agent', `${OWNER.workspaceId}_${OWNER.ownerId}`, 'messages-archive.jsonl');
    const archiveRaw = await readFile(archivePath, 'utf8');
    assert.equal(archiveRaw.trim().split('\n').length, 25);

    // Hot tail does not prematurely overwrite compactedDigest.
    const profile = await store.getProfile(OWNER);
    assert.equal(profile.compactedDigest, null);

    // Backward pagination crosses seamlessly from hot into archive.
    const tail = await store.listMessagesPage(OWNER, { limit: 200 });
    assert.equal(tail.messages.length, 200);
    assert.equal(tail.hasMore, true);
    assert.equal(tail.oldestMessageId, 'msg-026');
    const older = await store.listMessagesPage(OWNER, { beforeId: tail.oldestMessageId!, limit: 50 });
    assert.equal(older.messages.length, 25);
    assert.equal(older.hasMore, false);
    assert.equal(older.oldestMessageId, 'msg-001');

    // Bilingual archive search finds archived message #5.
    const zhHits = await store.searchMessages(OWNER, { query: '水彩 橘猫', platform: 'feishu' });
    assert.equal(zhHits.length, 1);
    assert.equal(zhHits[0]!.messageId, 'msg-005');
    assert.ok(zhHits[0]!.origin.includes('feishu'));

    // Toggle reaction on archived message #5 persists cleanly.
    const reacted = await store.toggleMessageReaction(OWNER, 'msg-005', '❤️', 'user');
    assert.equal(reacted?.reactions?.[0]?.emoji, '❤️');
    const fetched = await store.getMessageById(OWNER, 'msg-005');
    assert.equal(fetched?.reactions?.[0]?.emoji, '❤️');

    // Quote-reply to archived message #5 works inside runtime.handleTurn.
    let seenUserText = '';
    const runtime = createPersonalAgentRuntime({
      store,
      sessions: createFakeSessions().port,
      publicOrigin: 'https://studio.example.com',
      brain: {
        async runTurn(req) {
          seenUserText = req.userText;
          return { text: '记着呢！是水彩蓝底橘猫。' };
        },
      },
    });
    const turn = await runtime.handleTurn(OWNER, {
      text: '按之前那版继续',
      replyToMessageId: 'msg-005',
    });
    assert.equal(turn.userMessage.replyTo?.messageId, 'msg-005');
    assert.ok(seenUserText.includes('水彩蓝底橘猫'));
    await runtime.waitForIdleCompactions();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('rolling LLM compaction, zero blind spot buildOdiHistory tail slicing, resetSession, and manual /compact + HTTP routes', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pa-compact-'));
  try {
    const store = createLocalPersonalAgentStore(tmpDir);
    let resetCalls = 0;
    let summarizeCalls = 0;
    let recalledSnippet = '';

    const brain: PersonalAgentBrainPort = {
      async summarize(req) {
        summarizeCalls += 1;
        assert.ok(req.userText.includes('messages_to_compact'));
        return JSON.stringify({
          rollingSummary: '用户希望所有海报保持暖橙+天蓝配色；已启动霓虹太空游戏原型。',
          chapterSummary: '确认了暖橙+天蓝配色方案，并讨论了霓虹太空射击原型方向。',
          memories: [
            { scope: 'user_profile', key: 'palette_pref', content: '暖橙搭配天蓝色调' },
          ],
        });
      },
      resetSession() {
        resetCalls += 1;
      },
      async runTurn(req) {
        // Dynamically recall the early archived message using history_search + history_read.
        const searchRes = await req.executeTool('history_search', { query: 'sky lantern' });
        const hits = (searchRes.output as { hits: Array<{ messageId: string }> }).hits;
        assert.ok(hits.length > 0);
        const readRes = await req.executeTool('history_read', { aroundMessageId: hits[0]!.messageId, limit: 4 });
        const msgs = (readRes.output as { messages: Array<{ text: string }> }).messages;
        recalledSnippet = msgs.map((m) => m.text).join(' | ');
        return { text: `Found your earlier note: ${recalledSnippet}`, provider: 'mock' };
      },
    };

    const runtime = createPersonalAgentRuntime({
      store,
      sessions: createFakeSessions().port,
      publicOrigin: 'https://studio.example.com',
      brain,
    });

    // Seed 30 messages — message #1 holds a unique secret fact ("sky lantern festival theme").
    for (let i = 1; i <= 30; i += 1) {
      await store.appendMessage(OWNER, {
        id: `m-${String(i).padStart(2, '0')}`,
        role: i % 2 === 1 ? 'user' : 'assistant',
        text: i === 1
          ? 'Please remember our launch campaign uses the sky lantern festival theme.'
          : `Discussion message #${i} about poster layout and motion pacing.`,
        source: i === 1 ? { kind: 'channel', platform: 'discord', channelName: 'Launch Ops' } : { kind: 'web' },
        createdAt: new Date(Date.UTC(2026, 11, 10, 0, i)).toISOString(),
      });
    }

    // Trigger rolling auto-compaction via handleTurn / waitForIdleCompactions.
    const compacted = await runtime.compactNow(OWNER, { trigger: 'auto' });
    assert.equal(compacted.compacted, true);
    assert.equal(compacted.mode, 'llm');
    assert.equal(compacted.coveredCount, 14);
    assert.equal(compacted.promotedMemories, 1);
    assert.equal(summarizeCalls, 1);
    assert.equal(resetCalls, 1);

    const afterProfile = await store.getProfile(OWNER);
    assert.equal(afterProfile.compactedThroughMessageId, 'm-14');
    assert.equal(afterProfile.compactionCount, 1);
    const memories = await store.listMemories(OWNER);
    assert.ok(memories.some((m) => m.key === 'palette_pref'));

    // Verify buildOdiHistory preserves the NEWEST tail of long digests (fixes old slice(0, 1200) bug).
    const longDigest = `VERY_OLD_SENTINEL\n${'MIDDLE_NOTE '.repeat(320)}\nLATEST_DECISION: use warm orange`;
    const hist = buildOdiHistory(await store.listAllMessages(OWNER), {
      compactedDigest: longDigest,
      compactedThroughMessageId: 'm-14',
    });
    assert.ok(hist[0]!.text.includes('LATEST_DECISION: use warm orange'));
    assert.ok(!hist[0]!.text.includes('VERY_OLD_SENTINEL'));
    // Uncompacted turns m-15..m-30 (16 msgs) are all included with zero blind spot!
    assert.equal(hist.length, 17);
    assert.ok(hist[1]!.text.includes('#15'));
    assert.ok(hist[16]!.text.includes('#30'));

    // Dynamic on-demand recall via Brain tool-calling loop.
    const recallTurn = await runtime.handleTurn(OWNER, { text: 'What theme did we pick for the launch campaign?' });
    assert.ok(recallTurn.assistantMessage.text.includes('sky lantern festival theme'));
    assert.ok(recallTurn.assistantMessage.toolCalls?.some((c) => c.name === 'history_search'));
    assert.ok(recallTurn.assistantMessage.toolCalls?.some((c) => c.name === 'history_read'));

    // Verify deterministic /compact and /recall slash commands.
    const compactCmd = await runtime.handleTurn(OWNER, { text: '/compact poster palette' });
    assert.equal(compactCmd.command, 'compact');
    assert.equal(compactCmd.assistantMessage.toolCalls?.[0]?.name, 'context_compact');

    const recallCmd = await runtime.handleTurn(OWNER, { text: '/recall sky lantern' });
    assert.equal(recallCmd.command, 'recall');
    assert.ok(recallCmd.assistantMessage.text.includes('sky lantern festival theme'));

    // Verify HTTP routes.
    const app = createPersonalAgentRoutes({
      runtime,
      auth: async (c, next) => {
        const auth: AuthContext = {
          workspaceId: OWNER.workspaceId,
          userId: OWNER.ownerId,
          role: 'owner',
          scopes: ['projects:read', 'projects:write'],
          authMode: 'dev',
          authMethod: 'dev_bypass',
          entry: 'web',
          effectiveWriteAccess: 'writable',
        };
        c.set('auth', auth);
        await next();
      },
    });

    const pageRes = await app.request('/messages?limit=5');
    assert.equal(pageRes.status, 200);
    const pageJson = await pageRes.json() as { messages: unknown[]; hasMore: boolean };
    assert.equal(pageJson.messages.length, 5);
    assert.equal(pageJson.hasMore, true);

    const searchRes = await app.request('/messages/search?q=sky%20lantern&platform=discord');
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json() as { hits: Array<{ messageId: string }> };
    assert.equal(searchJson.hits[0]?.messageId, 'm-01');

    const aroundRes = await app.request('/messages/around/m-01?radius=2');
    assert.equal(aroundRes.status, 200);
    const aroundJson = await aroundRes.json() as { targetFound: boolean; messages: Array<{ id: string }> };
    assert.equal(aroundJson.targetFound, true);
    assert.equal(aroundJson.messages[0]?.id, 'm-01');

    const compactionsRes = await app.request('/compactions');
    assert.equal(compactionsRes.status, 200);
    const compactionsJson = await compactionsRes.json() as { compactions: unknown[]; compactedDigest: string | null };
    assert.ok(compactionsJson.compactions.length >= 2);
    assert.ok(compactionsJson.compactedDigest);

    const postCompactRes = await app.request('/compact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ focus: 'theme' }),
    });
    assert.equal(postCompactRes.status, 200);
    await runtime.waitForIdleCompactions();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('extractive compaction fallback works cleanly when no LLM brain is configured', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'pa-compact-fallback-'));
  try {
    const store = createLocalPersonalAgentStore(tmpDir);
    const runtime = createPersonalAgentRuntime({
      store,
      sessions: createFakeSessions().port,
      publicOrigin: 'https://studio.example.com',
    });
    for (let i = 1; i <= 10; i += 1) {
      await store.appendMessage(OWNER, {
        id: `e-${i}`,
        role: i % 2 === 1 ? 'user' : 'assistant',
        text: `Offline note #${i}`,
        source: { kind: 'web' },
      });
    }
    const res = await runtime.compactNow(OWNER, { trigger: 'manual', focus: 'offline' });
    assert.equal(res.compacted, true);
    assert.equal(res.mode, 'extractive');
    assert.ok(res.summary?.includes('Offline note #1'));
    assert.ok(res.summary?.includes('Focus: offline'));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
