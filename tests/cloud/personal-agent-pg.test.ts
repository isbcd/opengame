import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { getTableName } from 'drizzle-orm';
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

const ONLINE_DB_URL = process.env.OPENMOTION_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;

describe('Personal Agent PostgreSQL schema & store', () => {
  it('exposes all 7 Drizzle tables with expected names and store factory', () => {
    assert.equal(getTableName(personalAgentProfiles), 'personal_agent_profiles');
    assert.equal(getTableName(personalAgentMessages), 'personal_agent_messages');
    assert.equal(getTableName(personalAgentCompactions), 'personal_agent_compactions');
    assert.equal(getTableName(personalAgentMemories), 'personal_agent_memories');
    assert.equal(getTableName(personalAgentActivities), 'personal_agent_activities');
    assert.equal(getTableName(personalAgentSchedules), 'personal_agent_schedules');
    assert.equal(getTableName(personalAgentAuditLogs), 'personal_agent_audit_logs');
    assert.equal(typeof createPgPersonalAgentStore, 'function');
  });

  it(
    'persists archive, bilingual search, pagination, soft-delete watermark repair, compactions, audit logs, and tenant isolation in PostgreSQL',
    { skip: !ONLINE_DB_URL },
    async () => {
      await runMigrations({ connectionString: ONLINE_DB_URL! });
      const handle = createDbHandle({ connectionString: ONLINE_DB_URL! });
      const store = createPgPersonalAgentStore(handle.db);
      const userA = randomUUID();
      const userB = randomUUID();
      const wsA = randomUUID();
      const wsB = randomUUID();
      const ownerA = { workspaceId: wsA, ownerId: userA };
      const ownerB = { workspaceId: wsB, ownerId: userB };

      try {
        await handle.pool.query('INSERT INTO users(id,oidc_sub,display_name) VALUES ($1,$2,$2),($3,$4,$4)', [
          userA, userA, userB, userB,
        ]);
        await handle.pool.query(
          'INSERT INTO workspaces(id,slug,name,owner_user_id) VALUES ($1,$2,$2,$3),($4,$5,$5,$6)',
          [wsA, wsA, userA, wsB, wsB, userB],
        );

        await store.updateProfile(ownerA, { name: 'Odi PG', compactedDigest: 'Initial summary' });
        for (let i = 1; i <= 10; i += 1) {
          await store.appendMessage(ownerA, {
            id: `pg-msg-${i}`,
            role: i % 2 === 1 ? 'user' : 'assistant',
            text: i === 2 ? '确认飞书橘猫水彩海报方向' : `PG turn #${i}`,
            source: i === 2 ? { kind: 'channel', platform: 'feishu', channelName: 'Design' } : { kind: 'web' },
            createdAt: new Date(Date.UTC(2026, 11, 20, 0, i)).toISOString(),
          });
        }

        // Cross-tenant isolation
        assert.equal((await store.countMessages(ownerB)).total, 0);
        assert.equal(await store.deleteMessage(ownerB, 'pg-msg-2'), false);

        // Keyset pagination & bilingual search
        const page = await store.listMessagesPage(ownerA, { limit: 4 });
        assert.equal(page.messages.length, 4);
        assert.equal(page.hasMore, true);
        const hits = await store.searchMessages(ownerA, { query: '橘猫', platform: 'feishu' });
        assert.equal(hits[0]?.messageId, 'pg-msg-2');

        // Soft delete repairs compaction watermark
        await store.updateProfile(ownerA, { compactedThroughMessageId: 'pg-msg-3', compactedMessageCount: 3 });
        assert.equal(await store.deleteMessage(ownerA, 'pg-msg-3'), true);
        assert.equal((await store.getProfile(ownerA)).compactedThroughMessageId, 'pg-msg-2');

        // Compactions & audit logs
        await store.appendCompaction(ownerA, {
          summary: 'PG chapter 1',
          coveredCount: 2,
          fromMessageId: 'pg-msg-1',
          toMessageId: 'pg-msg-2',
          fromCreatedAt: new Date(Date.UTC(2026, 11, 20, 0, 1)).toISOString(),
          toCreatedAt: new Date(Date.UTC(2026, 11, 20, 0, 2)).toISOString(),
          mode: 'llm',
          trigger: 'manual',
        });
        assert.equal((await store.listCompactions(ownerA)).length, 1);

        await store.appendAuditLog(ownerA, {
          action: 'archive.export',
          actorSource: 'web',
          outcome: 'allowed',
          detail: { count: 9 },
        });
        assert.equal((await store.listAuditLogs(ownerA, 10)).length, 1);
      } finally {
        await handle.pool.query('DELETE FROM workspaces WHERE id IN ($1, $2)', [wsA, wsB]).catch(() => {});
        await handle.pool.query('DELETE FROM users WHERE id IN ($1, $2)', [userA, userB]).catch(() => {});
        await handle.close();
      }
    },
  );
});
