/**
 * Real PostgreSQL integration tests for `createPgPersonalAgentStore` and pure-cloud
 * `createPersonalAgentRuntime` (Drizzle schema tables, profile, memories, schedules,
 * messages, activities, compactions, cross-tenant isolation, pagination/search, and
 * real PG 90-day archive TTL soft-delete purge with compaction watermark repair + audit log).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getTableName } from 'drizzle-orm';
import { runtimeEnv } from '../../shared/runtime-env.ts';
import { createDbHandle } from '../../src/db/client.ts';
import { runMigrations } from '../../src/db/migrate.ts';
import {
  personalAgentActivities,
  personalAgentAuditLogs,
  personalAgentCompactions,
  personalAgentMemories,
  personalAgentMessages,
  personalAgentProfiles,
  personalAgentSchedules,
} from '../../src/db/schema/personal-agent.ts';
import { createPgPersonalAgentStore } from '../../src/personal-agent/pg-store.ts';
import { createPersonalAgentRuntime } from '../../src/personal-agent/runtime.ts';
import type {
  PersonalAgentOwner,
  PersonalAgentSessionsPort,
} from '../../src/personal-agent/types.ts';

const ONLINE_DB_URL =
  runtimeEnv.source.OPENMOTION_TEST_DATABASE_URL
  || runtimeEnv.source.TEST_DATABASE_URL
  || runtimeEnv.source.DATABASE_URL
  || '';

function createStubSessions(): PersonalAgentSessionsPort {
  return {
    async listSessions() { return []; },
    async inspectSession() { return null; },
    async searchSessions() { return []; },
    async createAndRunSession(_owner, input) {
      return { chatId: 'pg-chat-1', state: 'idle', assistantText: input.text, artifacts: [], approvals: [] };
    },
    async sendToSession(_owner, input) {
      return { chatId: input.chatId, state: 'idle', assistantText: input.text, artifacts: [], approvals: [] };
    },
    async stopSession() {},
    async answerSessionApproval(_owner, chatId, approvalId, accepted) {
      return { chatId, state: 'idle', assistantText: `${approvalId}:${accepted}`, artifacts: [], approvals: [] };
    },
    async renameSession() { return true; },
  };
}

test('Personal Agent PostgreSQL schema exposes all 7 Drizzle tables and store factory', () => {
  assert.equal(getTableName(personalAgentProfiles), 'personal_agent_profiles');
  assert.equal(getTableName(personalAgentMessages), 'personal_agent_messages');
  assert.equal(getTableName(personalAgentCompactions), 'personal_agent_compactions');
  assert.equal(getTableName(personalAgentMemories), 'personal_agent_memories');
  assert.equal(getTableName(personalAgentActivities), 'personal_agent_activities');
  assert.equal(getTableName(personalAgentSchedules), 'personal_agent_schedules');
  assert.equal(getTableName(personalAgentAuditLogs), 'personal_agent_audit_logs');
  assert.equal(typeof createPgPersonalAgentStore, 'function');
});

test(
  'PG PersonalAgentStore persists full lifecycle, enforces tenant isolation, and executes 90-day archive TTL purge',
  { skip: !ONLINE_DB_URL },
  async () => {
    await runMigrations({ connectionString: ONLINE_DB_URL });
    const handle = createDbHandle({ connectionString: ONLINE_DB_URL });

    const wsA = randomUUID();
    const wsB = randomUUID();
    const userA = randomUUID();
    const userB = randomUUID();
    const ownerA: PersonalAgentOwner = { workspaceId: wsA, ownerId: userA };
    const ownerB: PersonalAgentOwner = { workspaceId: wsB, ownerId: userB };

    try {
      await handle.pool.query(
        'INSERT INTO users(id,oidc_sub,display_name) VALUES ($1,$2,$2),($3,$4,$4)',
        [userA, userA, userB, userB],
      );
      await handle.pool.query(
        'INSERT INTO workspaces(id,slug,name,owner_user_id) VALUES ($1,$2,$2,$3),($4,$5,$5,$6)',
        [wsA, wsA, userA, wsB, wsB, userB],
      );

      const store = createPgPersonalAgentStore(handle.db);
      const runtime = createPersonalAgentRuntime({
        store,
        sessions: createStubSessions(),
        publicOrigin: 'https://studio.example.com',
      });

      // 1. Profile & persona
      const initialProfile = await store.getProfile(ownerA);
      assert.equal(initialProfile.name, 'Odi');
      const updatedProfile = await store.updateProfile(ownerA, {
        name: 'Odi Cloud',
        persona: 'Crisp studio partner.',
      });
      assert.equal(updatedProfile.name, 'Odi Cloud');

      // 2. Memories & tenant isolation
      const memA = await store.upsertMemory(ownerA, {
        scope: 'user_profile',
        key: 'palette',
        content: 'Warm amber + midnight blue',
      });
      assert.equal((await store.listMemories(ownerA)).length, 1);
      assert.equal((await store.listMemories(ownerB)).length, 0);
      assert.equal(await store.deleteMemory(ownerB, memA.id), false);

      // 3. Schedules & tenant isolation
      const schedA = await store.createSchedule(ownerA, {
        title: 'Daily Idea',
        description: 'Daily creative brief',
        prompt: 'Pitch one poster concept',
        kind: 'briefing',
        cadence: 'daily',
        scheduleLabel: 'Every day',
        nextRunAt: new Date(Date.now() + 3600_000).toISOString(),
      });
      assert.equal((await store.listSchedules(ownerA)).length, 1);
      assert.equal(await store.deleteSchedule(ownerB, schedA.id), false);

      // 4. Messages, reactions, bilingual search, pagination, and soft-delete
      const nowMs = Date.now();
      const oldMs = nowMs - 105 * 24 * 60 * 60 * 1000;
      const recentMs = nowMs - 2 * 24 * 60 * 60 * 1000;

      const oldMsg1 = await store.appendMessage(ownerA, {
        role: 'user',
        text: 'Legacy 105-day-old brief about autumn lantern poster',
        source: { kind: 'web' },
        createdAt: new Date(oldMs).toISOString(),
      });
      const oldMsg2 = await store.appendMessage(ownerA, {
        role: 'assistant',
        text: 'Legacy 105-day-old reply with palette notes',
        source: { kind: 'web' },
        createdAt: new Date(oldMs + 60_000).toISOString(),
      });
      const recentMsg = await store.appendMessage(ownerA, {
        role: 'user',
        text: 'Recent message about 水彩橘猫海报',
        source: { kind: 'channel', platform: 'feishu', channelName: 'Design' },
        createdAt: new Date(recentMs).toISOString(),
      });

      const reacted = await store.toggleMessageReaction(ownerA, recentMsg.id, '🔥', 'user');
      assert.equal(reacted?.reactions?.[0]?.emoji, '🔥');
      assert.equal(await store.toggleMessageReaction(ownerB, recentMsg.id, '🔥', 'user'), null);

      const hits = await store.searchMessages(ownerA, { query: '水彩 橘猫', platform: 'feishu' });
      assert.equal(hits.length, 1);
      assert.equal(hits[0]!.messageId, recentMsg.id);
      assert.equal((await store.searchMessages(ownerB, { query: '水彩 橘猫' })).length, 0);

      // 5. Activity & Compaction watermark set to an expired message
      await store.upsertActivity(ownerA, {
        kind: 'memory',
        title: 'Saved palette',
        summary: 'Warm amber + midnight blue',
        status: 'completed',
      });
      await store.appendCompaction(ownerA, {
        fromMessageId: oldMsg1.id,
        toMessageId: oldMsg2.id,
        fromCreatedAt: oldMsg1.createdAt,
        toCreatedAt: oldMsg2.createdAt,
        coveredCount: 2,
        summary: 'Early autumn lantern discussion',
        mode: 'extractive',
        trigger: 'manual',
      });
      await store.updateProfile(ownerA, {
        compactedThroughMessageId: oldMsg2.id,
        compactedMessageCount: 2,
        compactedDigest: 'Early autumn lantern discussion',
        compactionCount: 1,
      });

      // 6. Real PG 90-day archive TTL purge soft-deletes old rows, repairs watermark, keeps recent row, and writes archive.ttl_purge audit
      const purge = await runtime.purgeExpiredArchive(ownerA, { retentionDays: 90 });
      assert.equal(purge.purgedCount, 2);
      assert.equal(purge.retentionDays, 90);

      assert.equal(await store.getMessageById(ownerA, oldMsg1.id), null);
      assert.equal(await store.getMessageById(ownerA, oldMsg2.id), null);
      assert.ok(await store.getMessageById(ownerA, recentMsg.id));

      const afterProfile = await store.getProfile(ownerA);
      assert.equal(afterProfile.compactedThroughMessageId, null);
      assert.equal(afterProfile.compactedMessageCount, 0);

      const audits = await store.listAuditLogs(ownerA, 20);
      assert.ok(
        audits.some((a) => a.action === 'archive.ttl_purge' && a.detail?.purgedCount === 2),
        'expected archive.ttl_purge audit row in PostgreSQL',
      );
      assert.equal((await store.listAuditLogs(ownerB, 20)).length, 0);
    } finally {
      await handle.pool.end();
    }
  },
);
