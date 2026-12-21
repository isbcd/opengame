/**
 * PostgreSQL-backed Personal Agent store using Drizzle ORM.
 *
 * Every query is strictly scoped to `(workspaceId, ownerId)` for multi-tenant
 * isolation. Messages are archived durably with monotonic `seq` ordering for
 * fast keyset pagination, soft deletion & 90-day TTL purge with compaction-
 * watermark repair, parameterized `ILIKE` pre-filtering for bilingual search,
 * and persistent security/governance audit logs.
 */
import { randomUUID } from 'node:crypto';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  ilike,
  isNull,
  lt,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import {
  DEFAULT_PERSONAL_AGENT_NAME,
  DEFAULT_PERSONAL_AGENT_PERSONA,
  MAX_ARCHIVE_EXPORT_MESSAGES,
  MAX_PERSONAL_AGENT_ACTIVITIES,
  MAX_PERSONAL_AGENT_AUDIT_LOGS,
  MAX_PERSONAL_AGENT_COMPACTIONS,
  MAX_PERSONAL_AGENT_MESSAGES,
  MAX_PERSONAL_AGENT_SCHEDULES,
  MAX_USER_PROFILE_CHARS,
  MAX_WORKING_MEMORY_CHARS,
  defaultPersonalAgentPersona,
  isStockPersonalAgentPersona,
  resolvePersonalAgentIdentity,
  type PersonalAgentActivityItem,
  type PersonalAgentActivityKind,
  type PersonalAgentActivityStatus,
  type PersonalAgentAuditAction,
  type PersonalAgentBriefFeedback,
  type PersonalAgentCompactionSummary,
  type PersonalAgentHistoryHit,
  type PersonalAgentMemoryItem,
  type PersonalAgentMemoryScope,
  type PersonalAgentMessage,
  type PersonalAgentMessagesAroundResult,
  type PersonalAgentMessagesPage,
  type PersonalAgentProfile,
  type PersonalAgentScheduleCadence,
  type PersonalAgentScheduleKind,
  type PersonalAgentSchedulePatchInput,
  type PersonalAgentScheduleStatus,
  type PersonalAgentScheduledTask,
} from '../../shared/personal-agent.ts';
import type { ChannelPlatform } from '../../shared/channels.ts';
import { CloudError } from '../contracts/errors.ts';
import type { Database } from '../db/client.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import {
  personalAgentActivities,
  personalAgentAuditLogs,
  personalAgentCompactions,
  personalAgentMemories,
  personalAgentMessages,
  personalAgentProfiles,
  personalAgentSchedules,
} from '../db/schema/personal-agent.ts';
import {
  buildMessageSearchText,
  extractPreFilterTokens,
  searchArchivedMessages,
} from './archive-search.ts';
import type {
  PersonalAgentBriefPreferences,
  PersonalAgentExportOptions,
  PersonalAgentExtendedAuditAction,
  PersonalAgentHistorySearchOptions,
  PersonalAgentMessageCounts,
  PersonalAgentOwner,
  PersonalAgentProfileInternalPatch,
  PersonalAgentRuntimeAuditEvent,
  PersonalAgentStorePort,
} from './types.ts';

function iso(date: Date | string | null | undefined): string | null {
  if (!date) return null;
  return date instanceof Date ? date.toISOString() : new Date(date).toISOString();
}

function escapeIlikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function defaultProfile(): PersonalAgentProfile {
  return {
    name: DEFAULT_PERSONAL_AGENT_NAME,
    activeWorkerChatId: null,
    compactedDigest: null,
    compactedThroughMessageId: null,
    compactedMessageCount: 0,
    compactionCount: 0,
    lastCompactedAt: null,
    paused: false,
    persona: DEFAULT_PERSONAL_AGENT_PERSONA,
    proactivePushEnabled: true,
    updatedAt: new Date().toISOString(),
  };
}

function toProfile(row: typeof personalAgentProfiles.$inferSelect): PersonalAgentProfile {
  return {
    ...resolvePersonalAgentIdentity({ name: row.name, nameCustomized: row.nameCustomized, persona: row.persona }),
    nameCustomized: row.nameCustomized,
    activeWorkerChatId: row.activeWorkerChatId ?? null,
    compactedDigest: row.compactedDigest ?? null,
    compactedThroughMessageId: row.compactedThroughMessageId ?? null,
    compactedMessageCount: row.compactedMessageCount ?? 0,
    compactionCount: row.compactionCount ?? 0,
    lastCompactedAt: iso(row.lastCompactedAt),
    paused: Boolean(row.paused),
    proactivePushEnabled: row.proactivePushEnabled !== false,
    updatedAt: iso(row.updatedAt) ?? new Date().toISOString(),
  };
}

function toMessage(row: typeof personalAgentMessages.$inferSelect): PersonalAgentMessage {
  return row.dataJson;
}

function toCompaction(row: typeof personalAgentCompactions.$inferSelect): PersonalAgentCompactionSummary {
  return {
    id: row.id,
    summary: row.summary,
    coveredCount: row.coveredCount,
    fromMessageId: row.fromMessageId,
    toMessageId: row.toMessageId,
    fromCreatedAt: iso(row.fromCreatedAt) ?? new Date().toISOString(),
    toCreatedAt: iso(row.toCreatedAt) ?? new Date().toISOString(),
    mode: row.mode,
    trigger: row.trigger,
    ...(row.focus ? { focus: row.focus } : {}),
    createdAt: iso(row.createdAt) ?? new Date().toISOString(),
  };
}

function toMemory(row: typeof personalAgentMemories.$inferSelect): PersonalAgentMemoryItem {
  return {
    id: row.id,
    scope: row.scope,
    key: row.key,
    content: row.content,
    origin: row.origin,
    ...(row.sourceLabel ? { sourceLabel: row.sourceLabel } : {}),
    updatedAt: iso(row.updatedAt) ?? new Date().toISOString(),
  };
}

function toActivity(row: typeof personalAgentActivities.$inferSelect): PersonalAgentActivityItem {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    status: row.status,
    ...(row.chatId ? { chatId: row.chatId } : {}),
    ...(row.platform ? { platform: row.platform } : {}),
    createdAt: iso(row.createdAt) ?? new Date().toISOString(),
    updatedAt: iso(row.updatedAt) ?? new Date().toISOString(),
  };
}

function toSchedule(row: typeof personalAgentSchedules.$inferSelect): PersonalAgentScheduledTask {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    prompt: row.prompt,
    kind: row.kind,
    cadence: row.cadence,
    scheduleLabel: row.scheduleLabel,
    status: row.status,
    ...(row.presetId ? { presetId: row.presetId } : {}),
    ...(row.targetPlatform ? { targetPlatform: row.targetPlatform } : {}),
    ...(row.lastRunAt ? { lastRunAt: iso(row.lastRunAt) ?? undefined } : {}),
    ...(row.nextRunAt !== undefined ? { nextRunAt: iso(row.nextRunAt) } : {}),
    runCount: row.runCount ?? 0,
    ...(row.lastWorkerChatId ? { lastWorkerChatId: row.lastWorkerChatId } : {}),
    ...(row.lastResultSummary ? { lastResultSummary: row.lastResultSummary } : {}),
    createdAt: iso(row.createdAt) ?? new Date().toISOString(),
    updatedAt: iso(row.updatedAt) ?? new Date().toISOString(),
  };
}

function toAuditEvent(row: typeof personalAgentAuditLogs.$inferSelect): PersonalAgentRuntimeAuditEvent {
  return {
    id: row.id,
    action: row.action as PersonalAgentExtendedAuditAction,
    actorSource: row.actorSource,
    targetId: row.targetId ?? null,
    outcome: row.outcome,
    ...(row.detailJson ? { detail: row.detailJson } : {}),
    createdAt: iso(row.createdAt) ?? new Date().toISOString(),
  };
}

export function createPgPersonalAgentStore(db: Database): PersonalAgentStorePort {
  const ownerWhere = (table: { workspaceId: any; ownerId: any }, owner: PersonalAgentOwner) =>
    and(eq(table.workspaceId, owner.workspaceId), eq(table.ownerId, owner.ownerId));

  const activeMsgWhere = (owner: PersonalAgentOwner) =>
    and(ownerWhere(personalAgentMessages, owner), isNull(personalAgentMessages.deletedAt));

  async function ensureProfileRow(owner: PersonalAgentOwner): Promise<typeof personalAgentProfiles.$inferSelect> {
    const [existing] = await db
      .select()
      .from(personalAgentProfiles)
      .where(ownerWhere(personalAgentProfiles, owner))
      .limit(1);
    if (existing) return existing;
    const def = defaultProfile();
    const now = new Date();
    const [inserted] = await db
      .insert(personalAgentProfiles)
      .values(asInsert(personalAgentProfiles, {
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        name: def.name,
        nameCustomized: false,
        persona: def.persona ?? DEFAULT_PERSONAL_AGENT_PERSONA,
        activeWorkerChatId: null,
        compactedDigest: null,
        compactedThroughMessageId: null,
        compactedMessageCount: 0,
        compactionCount: 0,
        lastCompactedAt: null,
        paused: false,
        proactivePushEnabled: true,
        briefPrefsJson: { dismissedIds: [], feedback: {} },
        createdAt: now,
        updatedAt: now,
      }))
      .onConflictDoNothing()
      .returning();
    if (inserted) return inserted;
    const [reloaded] = await db
      .select()
      .from(personalAgentProfiles)
      .where(ownerWhere(personalAgentProfiles, owner))
      .limit(1);
    return reloaded!;
  }

  async function findMessageSeq(owner: PersonalAgentOwner, messageId: string): Promise<number | null> {
    const [row] = await db
      .select({ seq: personalAgentMessages.seq })
      .from(personalAgentMessages)
      .where(and(activeMsgWhere(owner), eq(personalAgentMessages.id, messageId)))
      .limit(1);
    return row ? Number(row.seq) : null;
  }

  async function countActiveMessages(owner: PersonalAgentOwner): Promise<number> {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(personalAgentMessages)
      .where(activeMsgWhere(owner));
    return Number(row?.count ?? 0);
  }

  async function getProfile(owner: PersonalAgentOwner): Promise<PersonalAgentProfile> {
    const [row] = await db
      .select()
      .from(personalAgentProfiles)
      .where(ownerWhere(personalAgentProfiles, owner))
      .limit(1);
    return row ? toProfile(row) : defaultProfile();
  }

  async function updateProfile(
    owner: PersonalAgentOwner,
    patch: PersonalAgentProfileInternalPatch,
  ): Promise<PersonalAgentProfile> {
    const currentRow = await ensureProfileRow(owner);
    const current = toProfile(currentRow);
    const name = patch.name === undefined ? current.name : patch.name.trim().slice(0, 60) || DEFAULT_PERSONAL_AGENT_NAME;
    const persona = patch.persona === undefined ? current.persona ?? DEFAULT_PERSONAL_AGENT_PERSONA : patch.persona.trim().slice(0, 2000);
    const nextPersona = isStockPersonalAgentPersona(persona, current.name)
      ? defaultPersonalAgentPersona(name)
      : persona;

    const [updated] = await db
      .update(personalAgentProfiles)
      .set(asUpdate(personalAgentProfiles, {
        name,
        nameCustomized: patch.name === undefined ? Boolean(current.nameCustomized) : Boolean(patch.name.trim()),
        persona: nextPersona,
        ...(patch.activeWorkerChatId !== undefined
          ? { activeWorkerChatId: patch.activeWorkerChatId ? patch.activeWorkerChatId.trim() : null }
          : {}),
        ...(patch.compactedDigest !== undefined ? { compactedDigest: patch.compactedDigest } : {}),
        ...(patch.compactedThroughMessageId !== undefined
          ? { compactedThroughMessageId: patch.compactedThroughMessageId ? patch.compactedThroughMessageId.trim() : null }
          : {}),
        ...(patch.compactedMessageCount !== undefined
          ? { compactedMessageCount: Math.max(0, Math.floor(patch.compactedMessageCount)) }
          : {}),
        ...(patch.compactionCount !== undefined
          ? { compactionCount: Math.max(0, Math.floor(patch.compactionCount)) }
          : {}),
        ...(patch.lastCompactedAt !== undefined
          ? { lastCompactedAt: patch.lastCompactedAt ? new Date(patch.lastCompactedAt) : null }
          : {}),
        ...(patch.paused !== undefined ? { paused: Boolean(patch.paused) } : {}),
        ...(patch.proactivePushEnabled !== undefined
          ? { proactivePushEnabled: Boolean(patch.proactivePushEnabled) }
          : {}),
        updatedAt: new Date(),
      }))
      .where(ownerWhere(personalAgentProfiles, owner))
      .returning();
    return toProfile(updated!);
  }

  async function listMessages(owner: PersonalAgentOwner): Promise<PersonalAgentMessage[]> {
    const rows = await db
      .select()
      .from(personalAgentMessages)
      .where(activeMsgWhere(owner))
      .orderBy(desc(personalAgentMessages.seq))
      .limit(MAX_PERSONAL_AGENT_MESSAGES);
    return rows.reverse().map(toMessage);
  }

  async function listAllMessages(owner: PersonalAgentOwner): Promise<PersonalAgentMessage[]> {
    const rows = await db
      .select()
      .from(personalAgentMessages)
      .where(activeMsgWhere(owner))
      .orderBy(asc(personalAgentMessages.seq));
    return rows.map(toMessage);
  }

  async function listUncompactedMessages(
    owner: PersonalAgentOwner,
    compactedThroughMessageId?: string | null,
    limit = 500,
  ): Promise<{ compactedCount: number; uncompacted: PersonalAgentMessage[] }> {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const watermark = compactedThroughMessageId?.trim() || null;
    const watermarkSeq = watermark ? await findMessageSeq(owner, watermark) : null;

    if (watermarkSeq === null) {
      const rows = await db
        .select()
        .from(personalAgentMessages)
        .where(activeMsgWhere(owner))
        .orderBy(asc(personalAgentMessages.seq))
        .limit(safeLimit);
      return {
        compactedCount: 0,
        uncompacted: rows.map(toMessage),
      };
    }

    const [compactedRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(personalAgentMessages)
      .where(and(activeMsgWhere(owner), lte(personalAgentMessages.seq, watermarkSeq)));
    const rows = await db
      .select()
      .from(personalAgentMessages)
      .where(and(activeMsgWhere(owner), gt(personalAgentMessages.seq, watermarkSeq)))
      .orderBy(asc(personalAgentMessages.seq))
      .limit(safeLimit);
    return {
      compactedCount: Number(compactedRow?.count ?? 0),
      uncompacted: rows.map(toMessage),
    };
  }

  async function countMessages(owner: PersonalAgentOwner): Promise<PersonalAgentMessageCounts> {
    const total = await countActiveMessages(owner);
    const hot = Math.min(total, MAX_PERSONAL_AGENT_MESSAGES);
    return { total, hot, archived: Math.max(0, total - hot) };
  }

  async function listMessagesPage(
    owner: PersonalAgentOwner,
    opts?: { beforeId?: string; afterId?: string; limit?: number },
  ): Promise<PersonalAgentMessagesPage> {
    const rawLimit = typeof opts?.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 80;
    const limit = Math.max(1, Math.min(200, rawLimit));
    const totalMessages = await countActiveMessages(owner);
    if (totalMessages === 0) {
      return { messages: [], hasMore: false, totalMessages: 0, oldestMessageId: null, newestMessageId: null };
    }

    if (opts?.beforeId) {
      const targetSeq = await findMessageSeq(owner, opts.beforeId);
      if (targetSeq === null) {
        return { messages: [], hasMore: false, totalMessages, oldestMessageId: null, newestMessageId: null };
      }
      const rows = await db
        .select()
        .from(personalAgentMessages)
        .where(and(activeMsgWhere(owner), lt(personalAgentMessages.seq, targetSeq)))
        .orderBy(desc(personalAgentMessages.seq))
        .limit(limit + 1);
      const hasMore = rows.length > limit;
      const slice = rows.slice(0, limit).reverse().map(toMessage);
      return {
        messages: slice,
        hasMore,
        totalMessages,
        oldestMessageId: slice[0]?.id ?? null,
        newestMessageId: slice[slice.length - 1]?.id ?? null,
      };
    }

    if (opts?.afterId) {
      const targetSeq = await findMessageSeq(owner, opts.afterId);
      if (targetSeq === null) {
        return { messages: [], hasMore: false, totalMessages, oldestMessageId: null, newestMessageId: null };
      }
      const rows = await db
        .select()
        .from(personalAgentMessages)
        .where(and(activeMsgWhere(owner), gt(personalAgentMessages.seq, targetSeq)))
        .orderBy(asc(personalAgentMessages.seq))
        .limit(limit + 1);
      const hasMore = rows.length > limit;
      const slice = rows.slice(0, limit).map(toMessage);
      return {
        messages: slice,
        hasMore,
        totalMessages,
        oldestMessageId: slice[0]?.id ?? null,
        newestMessageId: slice[slice.length - 1]?.id ?? null,
      };
    }

    const rows = await db
      .select()
      .from(personalAgentMessages)
      .where(activeMsgWhere(owner))
      .orderBy(desc(personalAgentMessages.seq))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const slice = rows.slice(0, limit).reverse().map(toMessage);
    return {
      messages: slice,
      hasMore,
      totalMessages,
      oldestMessageId: slice[0]?.id ?? null,
      newestMessageId: slice[slice.length - 1]?.id ?? null,
    };
  }

  async function getMessageById(
    owner: PersonalAgentOwner,
    messageId: string,
  ): Promise<PersonalAgentMessage | null> {
    const [row] = await db
      .select()
      .from(personalAgentMessages)
      .where(and(activeMsgWhere(owner), eq(personalAgentMessages.id, messageId.trim())))
      .limit(1);
    return row ? toMessage(row) : null;
  }

  async function listMessagesAround(
    owner: PersonalAgentOwner,
    messageId: string,
    radius = 6,
  ): Promise<PersonalAgentMessagesAroundResult> {
    const totalMessages = await countActiveMessages(owner);
    const safeRadius = Math.max(1, Math.min(20, Math.floor(radius)));
    const [targetRow] = await db
      .select()
      .from(personalAgentMessages)
      .where(and(activeMsgWhere(owner), eq(personalAgentMessages.id, messageId.trim())))
      .limit(1);
    if (!targetRow) {
      return {
        targetFound: false,
        messages: [],
        hasBefore: false,
        hasAfter: false,
        oldestMessageId: null,
        newestMessageId: null,
        totalMessages,
      };
    }
    const targetSeq = Number(targetRow.seq);
    const [beforeRows, afterRows] = await Promise.all([
      db
        .select()
        .from(personalAgentMessages)
        .where(and(activeMsgWhere(owner), lt(personalAgentMessages.seq, targetSeq)))
        .orderBy(desc(personalAgentMessages.seq))
        .limit(safeRadius + 1),
      db
        .select()
        .from(personalAgentMessages)
        .where(and(activeMsgWhere(owner), gt(personalAgentMessages.seq, targetSeq)))
        .orderBy(asc(personalAgentMessages.seq))
        .limit(safeRadius + 1),
    ]);
    const hasBefore = beforeRows.length > safeRadius;
    const hasAfter = afterRows.length > safeRadius;
    const messages = [
      ...beforeRows.slice(0, safeRadius).reverse().map(toMessage),
      toMessage(targetRow),
      ...afterRows.slice(0, safeRadius).map(toMessage),
    ];
    return {
      targetFound: true,
      messages,
      hasBefore,
      hasAfter,
      oldestMessageId: messages[0]?.id ?? null,
      newestMessageId: messages[messages.length - 1]?.id ?? null,
      totalMessages,
    };
  }

  async function searchMessages(
    owner: PersonalAgentOwner,
    opts: PersonalAgentHistorySearchOptions,
  ): Promise<PersonalAgentHistoryHit[]> {
    const conditions = [activeMsgWhere(owner)];
    if (opts.role) {
      conditions.push(eq(personalAgentMessages.role, opts.role));
    }
    if (opts.platform?.trim()) {
      const p = opts.platform.trim().toLowerCase();
      conditions.push(or(
        eq(personalAgentMessages.sourcePlatform, p as ChannelPlatform),
        eq(personalAgentMessages.sourceKind, p as PersonalAgentMessage['source']['kind']),
      )!);
    }
    if (opts.workerChatId?.trim()) {
      conditions.push(eq(personalAgentMessages.workerChatId, opts.workerChatId.trim()));
    }
    if (opts.hasArtifacts !== undefined) {
      conditions.push(eq(personalAgentMessages.hasArtifacts, opts.hasArtifacts));
    }
    if (opts.since && !Number.isNaN(Date.parse(opts.since))) {
      conditions.push(gte(personalAgentMessages.createdAt, new Date(opts.since)));
    }
    if (opts.until && !Number.isNaN(Date.parse(opts.until))) {
      conditions.push(lte(personalAgentMessages.createdAt, new Date(opts.until)));
    }

    const preTokens = extractPreFilterTokens(opts.query ?? '', 6);
    if (preTokens.length > 0) {
      const tokenPreds = preTokens.map((tok) =>
        ilike(personalAgentMessages.searchText, `%${escapeIlikePattern(tok)}%`),
      );
      conditions.push(or(...tokenPreds)!);
    } else if ((opts.query ?? '').trim()) {
      const escaped = escapeIlikePattern(opts.query.trim().toLowerCase());
      conditions.push(ilike(personalAgentMessages.searchText, `%${escaped}%`));
    }

    const rows = await db
      .select()
      .from(personalAgentMessages)
      .where(and(...conditions))
      .orderBy(desc(personalAgentMessages.seq))
      .limit(500);
    const candidates = rows.reverse().map(toMessage);
    return searchArchivedMessages(candidates, opts);
  }

  async function deleteMessage(owner: PersonalAgentOwner, messageId: string): Promise<boolean> {
    const id = messageId.trim();
    const [target] = await db
      .select({ id: personalAgentMessages.id, seq: personalAgentMessages.seq })
      .from(personalAgentMessages)
      .where(and(activeMsgWhere(owner), eq(personalAgentMessages.id, id)))
      .limit(1);
    if (!target) return false;

    const now = new Date();
    await db
      .update(personalAgentMessages)
      .set(asUpdate(personalAgentMessages, { deletedAt: now, updatedAt: now }))
      .where(and(ownerWhere(personalAgentMessages, owner), eq(personalAgentMessages.id, id)));

    const profile = await getProfile(owner);
    if (profile.compactedThroughMessageId === id) {
      const [prevRow] = await db
        .select({ id: personalAgentMessages.id, seq: personalAgentMessages.seq })
        .from(personalAgentMessages)
        .where(and(activeMsgWhere(owner), lt(personalAgentMessages.seq, Number(target.seq))))
        .orderBy(desc(personalAgentMessages.seq))
        .limit(1);
      if (prevRow) {
        const [remainingRow] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(personalAgentMessages)
          .where(and(activeMsgWhere(owner), lte(personalAgentMessages.seq, Number(prevRow.seq))));
        await updateProfile(owner, {
          compactedThroughMessageId: prevRow.id,
          compactedMessageCount: Number(remainingRow?.count ?? 0),
        });
      } else {
        await updateProfile(owner, {
          compactedThroughMessageId: null,
          compactedMessageCount: 0,
        });
      }
    }
    return true;
  }

  /**
   * Soft-deletes archived messages older than `olderThanIso` (e.g. 90-day TTL)
   * and repairs the profile's compaction watermark & count when expired rows
   * include or precede `compactedThroughMessageId`.
   */
  async function purgeExpiredMessages(owner: PersonalAgentOwner, olderThanIso: string): Promise<number> {
    const cutoffMs = Date.parse(olderThanIso);
    if (Number.isNaN(cutoffMs)) {
      throw new CloudError('INVALID_ARGUMENT', 'olderThanIso must be a valid ISO-8601 timestamp.', { status: 400 });
    }
    const cutoffDate = new Date(cutoffMs);
    const expiredRows = await db
      .select({ id: personalAgentMessages.id, seq: personalAgentMessages.seq })
      .from(personalAgentMessages)
      .where(and(activeMsgWhere(owner), lt(personalAgentMessages.createdAt, cutoffDate)));

    if (expiredRows.length === 0) {
      return 0;
    }

    const now = new Date();
    await db
      .update(personalAgentMessages)
      .set(asUpdate(personalAgentMessages, { deletedAt: now, updatedAt: now }))
      .where(and(activeMsgWhere(owner), lt(personalAgentMessages.createdAt, cutoffDate)));

    const profile = await getProfile(owner);
    if (profile.compactedThroughMessageId) {
      const expiredWatermark = expiredRows.find((row) => row.id === profile.compactedThroughMessageId);
      if (expiredWatermark) {
        const [prevRow] = await db
          .select({ id: personalAgentMessages.id, seq: personalAgentMessages.seq })
          .from(personalAgentMessages)
          .where(and(activeMsgWhere(owner), lt(personalAgentMessages.seq, Number(expiredWatermark.seq))))
          .orderBy(desc(personalAgentMessages.seq))
          .limit(1);
        if (prevRow) {
          const [remainingRow] = await db
            .select({ count: sql<number>`count(*)::int` })
            .from(personalAgentMessages)
            .where(and(activeMsgWhere(owner), lte(personalAgentMessages.seq, Number(prevRow.seq))));
          await updateProfile(owner, {
            compactedThroughMessageId: prevRow.id,
            compactedMessageCount: Number(remainingRow?.count ?? 0),
          });
        } else {
          await updateProfile(owner, {
            compactedThroughMessageId: null,
            compactedMessageCount: 0,
          });
        }
      } else {
        const watermarkSeq = await findMessageSeq(owner, profile.compactedThroughMessageId);
        if (watermarkSeq !== null) {
          const [remainingRow] = await db
            .select({ count: sql<number>`count(*)::int` })
            .from(personalAgentMessages)
            .where(and(activeMsgWhere(owner), lte(personalAgentMessages.seq, watermarkSeq)));
          const remainingCount = Number(remainingRow?.count ?? 0);
          if (remainingCount !== (profile.compactedMessageCount ?? 0)) {
            await updateProfile(owner, { compactedMessageCount: remainingCount });
          }
        }
      }
    }

    return expiredRows.length;
  }

  async function exportMessages(
    owner: PersonalAgentOwner,
    opts?: PersonalAgentExportOptions,
  ): Promise<{
    messages: PersonalAgentMessage[];
    hasMore: boolean;
    totalMessages: number;
    nextAfterMessageId: string | null;
  }> {
    const rawLimit = typeof opts?.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 1000;
    const limit = Math.max(1, Math.min(MAX_ARCHIVE_EXPORT_MESSAGES, rawLimit));
    const conditions = [activeMsgWhere(owner)];
    if (opts?.platform?.trim()) {
      const p = opts.platform.trim().toLowerCase();
      conditions.push(or(
        eq(personalAgentMessages.sourcePlatform, p as ChannelPlatform),
        eq(personalAgentMessages.sourceKind, p as PersonalAgentMessage['source']['kind']),
      )!);
    }
    if (opts?.since && !Number.isNaN(Date.parse(opts.since))) {
      conditions.push(gte(personalAgentMessages.createdAt, new Date(opts.since)));
    }
    if (opts?.until && !Number.isNaN(Date.parse(opts.until))) {
      conditions.push(lte(personalAgentMessages.createdAt, new Date(opts.until)));
    }

    const [totalRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(personalAgentMessages)
      .where(and(...conditions));
    const totalMessages = Number(totalRow?.count ?? 0);

    if (opts?.afterId) {
      const afterSeq = await findMessageSeq(owner, opts.afterId);
      if (afterSeq !== null) {
        conditions.push(gt(personalAgentMessages.seq, afterSeq));
      }
    }

    const rows = await db
      .select()
      .from(personalAgentMessages)
      .where(and(...conditions))
      .orderBy(asc(personalAgentMessages.seq))
      .limit(limit + 1);
    const hasMore = rows.length > limit;
    const messages = rows.slice(0, limit).map(toMessage);
    return {
      messages,
      hasMore,
      totalMessages,
      nextAfterMessageId: hasMore ? (messages[messages.length - 1]?.id ?? null) : null,
    };
  }

  async function appendMessage(
    owner: PersonalAgentOwner,
    message: Omit<PersonalAgentMessage, 'id' | 'createdAt'> & { id?: string; createdAt?: string },
  ): Promise<PersonalAgentMessage> {
    const id = message.id ?? randomUUID();
    const createdAtIso = message.createdAt ?? new Date().toISOString();
    const record: PersonalAgentMessage = {
      ...message,
      id,
      createdAt: createdAtIso,
    };
    const now = new Date();
    const createdAtDate = Number.isNaN(Date.parse(createdAtIso)) ? now : new Date(createdAtIso);
    const workerChatId = record.source.workerChatId ?? record.activeWorkerChatId ?? null;
    await db
      .insert(personalAgentMessages)
      .values(asInsert(personalAgentMessages, {
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        id: record.id,
        role: record.role,
        title: record.title ?? null,
        text: record.text,
        sourceKind: record.source.kind,
        sourcePlatform: record.source.platform ?? null,
        workerChatId,
        proactive: Boolean(record.proactive),
        hasArtifacts: Boolean(record.artifacts && record.artifacts.length > 0),
        dataJson: record,
        searchText: buildMessageSearchText(record),
        deletedAt: null,
        createdAt: createdAtDate,
        updatedAt: now,
      }));
    return record;
  }

  async function toggleMessageReaction(
    owner: PersonalAgentOwner,
    messageId: string,
    rawEmoji: string,
    by: 'user' | 'assistant' = 'user',
  ): Promise<PersonalAgentMessage | null> {
    const emoji = rawEmoji.trim();
    if (!emoji || emoji.length > 16) {
      throw new CloudError('INVALID_ARGUMENT', 'A valid reaction emoji is required.', { status: 400 });
    }
    const [row] = await db
      .select()
      .from(personalAgentMessages)
      .where(and(activeMsgWhere(owner), eq(personalAgentMessages.id, messageId)))
      .limit(1);
    if (!row) return null;

    const target = { ...row.dataJson };
    const existing = Array.isArray(target.reactions) ? [...target.reactions] : [];
    const matchIndex = existing.findIndex((item) => item.emoji === emoji && item.by === by);
    if (matchIndex >= 0) {
      existing.splice(matchIndex, 1);
    } else {
      existing.push({ emoji, by, createdAt: new Date().toISOString() });
      if (existing.length > 8) existing.splice(0, existing.length - 8);
    }
    target.reactions = existing.length > 0 ? existing : undefined;

    await db
      .update(personalAgentMessages)
      .set(asUpdate(personalAgentMessages, {
        dataJson: target,
        updatedAt: new Date(),
      }))
      .where(and(ownerWhere(personalAgentMessages, owner), eq(personalAgentMessages.id, messageId)));
    return target;
  }

  async function listCompactions(owner: PersonalAgentOwner): Promise<PersonalAgentCompactionSummary[]> {
    const rows = await db
      .select()
      .from(personalAgentCompactions)
      .where(ownerWhere(personalAgentCompactions, owner))
      .orderBy(desc(personalAgentCompactions.seq))
      .limit(MAX_PERSONAL_AGENT_COMPACTIONS);
    return rows.reverse().map(toCompaction);
  }

  async function appendCompaction(
    owner: PersonalAgentOwner,
    entry: Omit<PersonalAgentCompactionSummary, 'id' | 'createdAt'> & { id?: string; createdAt?: string },
  ): Promise<PersonalAgentCompactionSummary> {
    const id = entry.id ?? randomUUID();
    const createdAtIso = entry.createdAt ?? new Date().toISOString();
    const [row] = await db
      .insert(personalAgentCompactions)
      .values(asInsert(personalAgentCompactions, {
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        id,
        summary: entry.summary,
        coveredCount: entry.coveredCount,
        fromMessageId: entry.fromMessageId,
        toMessageId: entry.toMessageId,
        fromCreatedAt: new Date(entry.fromCreatedAt),
        toCreatedAt: new Date(entry.toCreatedAt),
        mode: entry.mode,
        trigger: entry.trigger,
        focus: entry.focus ?? null,
        createdAt: new Date(createdAtIso),
      }))
      .returning();
    return toCompaction(row!);
  }

  async function listMemories(owner: PersonalAgentOwner): Promise<PersonalAgentMemoryItem[]> {
    const rows = await db
      .select()
      .from(personalAgentMemories)
      .where(ownerWhere(personalAgentMemories, owner))
      .orderBy(asc(personalAgentMemories.updatedAt));
    return rows.map(toMemory);
  }

  async function upsertMemory(
    owner: PersonalAgentOwner,
    input: {
      scope: PersonalAgentMemoryScope;
      key: string;
      content: string;
      origin?: 'auto' | 'manual';
      sourceLabel?: string;
    },
  ): Promise<PersonalAgentMemoryItem> {
    const key = input.key.trim().slice(0, 80);
    const content = input.content.trim();
    if (!key) throw new CloudError('INVALID_ARGUMENT', 'Memory key is required.', { status: 400 });
    if (!content) throw new CloudError('INVALID_ARGUMENT', 'Memory content is required.', { status: 400 });

    const items = await listMemories(owner);
    const keyLower = key.toLowerCase();
    const existing = items.find((m) => m.scope === input.scope && m.key.toLowerCase() === keyLower);
    const limit = input.scope === 'user_profile' ? MAX_USER_PROFILE_CHARS : MAX_WORKING_MEMORY_CHARS;
    const otherUsed = items.reduce((sum, item) => {
      if (item.scope !== input.scope || item.id === existing?.id) return sum;
      return sum + item.key.length + item.content.length;
    }, 0);
    const nextUsed = otherUsed + key.length + content.length;
    if (nextUsed > limit) {
      const scopeLabel = input.scope === 'user_profile' ? 'About you' : 'Working notes';
      throw new CloudError(
        'INVALID_ARGUMENT',
        `${scopeLabel} memory exceeds the ${limit}-character budget (${nextUsed}/${limit}). Remove or shorten an existing note first.`,
        { status: 400 },
      );
    }

    const id = existing?.id ?? randomUUID();
    const origin = input.origin ?? existing?.origin ?? 'manual';
    const sourceLabel = input.sourceLabel ?? existing?.sourceLabel ?? null;
    const now = new Date();
    const [saved] = await db
      .insert(personalAgentMemories)
      .values(asInsert(personalAgentMemories, {
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        id,
        scope: input.scope,
        key,
        keyLower,
        content,
        origin,
        sourceLabel,
        updatedAt: now,
      }))
      .onConflictDoUpdate({
        target: [
          personalAgentMemories.workspaceId,
          personalAgentMemories.ownerId,
          personalAgentMemories.scope,
          personalAgentMemories.keyLower,
        ],
        set: asUpdate(personalAgentMemories, {
          key,
          content,
          origin,
          sourceLabel,
          updatedAt: now,
        }),
      })
      .returning();
    return toMemory(saved!);
  }

  async function deleteMemory(owner: PersonalAgentOwner, idOrKey: string): Promise<boolean> {
    const needle = idOrKey.trim().toLowerCase();
    if (!needle) return false;
    const deleted = await db
      .delete(personalAgentMemories)
      .where(and(
        ownerWhere(personalAgentMemories, owner),
        or(
          sql`lower(${personalAgentMemories.id}) = ${needle}`,
          eq(personalAgentMemories.keyLower, needle),
        ),
      ))
      .returning({ id: personalAgentMemories.id });
    return deleted.length > 0;
  }

  async function listActivities(owner: PersonalAgentOwner): Promise<PersonalAgentActivityItem[]> {
    const rows = await db
      .select()
      .from(personalAgentActivities)
      .where(ownerWhere(personalAgentActivities, owner))
      .orderBy(desc(personalAgentActivities.updatedAt))
      .limit(MAX_PERSONAL_AGENT_ACTIVITIES);
    return rows.map(toActivity);
  }

  async function upsertActivity(
    owner: PersonalAgentOwner,
    input: {
      id?: string;
      kind: PersonalAgentActivityKind;
      title: string;
      summary: string;
      status: PersonalAgentActivityStatus;
      chatId?: string;
      platform?: string;
    },
  ): Promise<PersonalAgentActivityItem> {
    const id = input.id ?? randomUUID();
    const now = new Date();
    const title = input.title.trim().slice(0, 80) || 'Activity';
    const summary = input.summary.trim().slice(0, 220);
    const platform = (input.platform as ChannelPlatform | undefined) ?? null;
    const [saved] = await db
      .insert(personalAgentActivities)
      .values(asInsert(personalAgentActivities, {
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        id,
        kind: input.kind,
        title,
        summary,
        status: input.status,
        chatId: input.chatId ?? null,
        platform,
        createdAt: now,
        updatedAt: now,
      }))
      .onConflictDoUpdate({
        target: [
          personalAgentActivities.workspaceId,
          personalAgentActivities.ownerId,
          personalAgentActivities.id,
        ],
        set: asUpdate(personalAgentActivities, {
          kind: input.kind,
          title,
          summary,
          status: input.status,
          chatId: input.chatId ?? null,
          platform,
          updatedAt: now,
        }),
      })
      .returning();
    return toActivity(saved!);
  }

  async function listSchedules(owner: PersonalAgentOwner): Promise<PersonalAgentScheduledTask[]> {
    const rows = await db
      .select()
      .from(personalAgentSchedules)
      .where(ownerWhere(personalAgentSchedules, owner))
      .orderBy(desc(personalAgentSchedules.updatedAt))
      .limit(MAX_PERSONAL_AGENT_SCHEDULES);
    return rows.map(toSchedule);
  }

  async function createSchedule(
    owner: PersonalAgentOwner,
    input: {
      presetId?: string;
      title: string;
      description: string;
      prompt: string;
      kind: PersonalAgentScheduleKind;
      cadence: PersonalAgentScheduleCadence;
      scheduleLabel: string;
      status?: PersonalAgentScheduleStatus;
      targetPlatform?: string;
      nextRunAt?: string | null;
    },
  ): Promise<PersonalAgentScheduledTask> {
    const existing = await listSchedules(owner);
    if (existing.length >= MAX_PERSONAL_AGENT_SCHEDULES) {
      throw new CloudError(
        'INVALID_ARGUMENT',
        `You can keep up to ${MAX_PERSONAL_AGENT_SCHEDULES} follow-up routines. Remove one before adding another.`,
        { status: 400 },
      );
    }
    const now = new Date();
    const targetPlatform = (input.targetPlatform as ChannelPlatform | undefined) ?? null;
    const [saved] = await db
      .insert(personalAgentSchedules)
      .values(asInsert(personalAgentSchedules, {
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        id: randomUUID(),
        presetId: input.presetId ?? null,
        title: input.title.trim().slice(0, 80) || 'Follow-up task',
        description: input.description.trim().slice(0, 240),
        prompt: input.prompt.trim().slice(0, 2000),
        kind: input.kind,
        cadence: input.cadence,
        scheduleLabel: input.scheduleLabel.trim().slice(0, 60) || input.cadence,
        status: input.status ?? 'active',
        targetPlatform,
        nextRunAt: input.nextRunAt ? new Date(input.nextRunAt) : null,
        runCount: 0,
        createdAt: now,
        updatedAt: now,
      }))
      .returning();
    return toSchedule(saved!);
  }

  async function updateSchedule(
    owner: PersonalAgentOwner,
    id: string,
    patch: PersonalAgentSchedulePatchInput & {
      lastRunAt?: string;
      nextRunAt?: string | null;
      runCount?: number;
      lastWorkerChatId?: string;
      lastResultSummary?: string;
    },
  ): Promise<PersonalAgentScheduledTask | null> {
    const [prev] = await db
      .select()
      .from(personalAgentSchedules)
      .where(and(ownerWhere(personalAgentSchedules, owner), eq(personalAgentSchedules.id, id)))
      .limit(1);
    if (!prev) return null;

    const [updated] = await db
      .update(personalAgentSchedules)
      .set(asUpdate(personalAgentSchedules, {
        ...(patch.title !== undefined ? { title: patch.title.trim().slice(0, 80) || prev.title } : {}),
        ...(patch.description !== undefined ? { description: patch.description.trim().slice(0, 240) } : {}),
        ...(patch.prompt !== undefined ? { prompt: patch.prompt.trim().slice(0, 2000) || prev.prompt } : {}),
        ...(patch.cadence !== undefined ? { cadence: patch.cadence } : {}),
        ...(patch.scheduleLabel !== undefined ? { scheduleLabel: patch.scheduleLabel.trim().slice(0, 60) || prev.scheduleLabel } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.targetPlatform === null
          ? { targetPlatform: null }
          : patch.targetPlatform !== undefined
            ? { targetPlatform: patch.targetPlatform as ChannelPlatform }
            : {}),
        ...(patch.lastRunAt !== undefined ? { lastRunAt: new Date(patch.lastRunAt) } : {}),
        ...(patch.nextRunAt !== undefined ? { nextRunAt: patch.nextRunAt ? new Date(patch.nextRunAt) : null } : {}),
        ...(patch.runCount !== undefined ? { runCount: patch.runCount } : {}),
        ...(patch.lastWorkerChatId !== undefined ? { lastWorkerChatId: patch.lastWorkerChatId } : {}),
        ...(patch.lastResultSummary !== undefined ? { lastResultSummary: patch.lastResultSummary.slice(0, 260) } : {}),
        updatedAt: new Date(),
      }))
      .where(and(ownerWhere(personalAgentSchedules, owner), eq(personalAgentSchedules.id, id)))
      .returning();
    return updated ? toSchedule(updated) : null;
  }

  async function deleteSchedule(owner: PersonalAgentOwner, id: string): Promise<boolean> {
    const deleted = await db
      .delete(personalAgentSchedules)
      .where(and(ownerWhere(personalAgentSchedules, owner), eq(personalAgentSchedules.id, id)))
      .returning({ id: personalAgentSchedules.id });
    return deleted.length > 0;
  }

  async function getBriefPreferences(owner: PersonalAgentOwner): Promise<PersonalAgentBriefPreferences> {
    const [row] = await db
      .select({ briefPrefsJson: personalAgentProfiles.briefPrefsJson })
      .from(personalAgentProfiles)
      .where(ownerWhere(personalAgentProfiles, owner))
      .limit(1);
    const prefs = row?.briefPrefsJson;
    if (!prefs || typeof prefs !== 'object') {
      return { dismissedIds: [], feedback: {} };
    }
    return {
      dismissedIds: Array.isArray(prefs.dismissedIds) ? prefs.dismissedIds.filter((x): x is string => typeof x === 'string') : [],
      feedback: prefs.feedback && typeof prefs.feedback === 'object' ? { ...prefs.feedback } : {},
    };
  }

  async function recordBriefFeedback(
    owner: PersonalAgentOwner,
    briefId: string,
    feedback: PersonalAgentBriefFeedback,
  ): Promise<PersonalAgentBriefPreferences> {
    await ensureProfileRow(owner);
    const prefs = await getBriefPreferences(owner);
    if (feedback === 'dismiss') {
      if (!prefs.dismissedIds.includes(briefId)) {
        prefs.dismissedIds.push(briefId);
        if (prefs.dismissedIds.length > 200) prefs.dismissedIds = prefs.dismissedIds.slice(-200);
      }
    } else {
      prefs.feedback[briefId] = feedback;
    }
    await db
      .update(personalAgentProfiles)
      .set(asUpdate(personalAgentProfiles, {
        briefPrefsJson: prefs,
        updatedAt: new Date(),
      }))
      .where(ownerWhere(personalAgentProfiles, owner));
    return prefs;
  }

  async function appendAuditLog(
    owner: PersonalAgentOwner,
    entry: Omit<PersonalAgentRuntimeAuditEvent, 'id' | 'createdAt'> & { id?: string; createdAt?: string },
  ): Promise<PersonalAgentRuntimeAuditEvent> {
    const createdAtIso = entry.createdAt ?? new Date().toISOString();
    const [row] = await db
      .insert(personalAgentAuditLogs)
      .values(asInsert(personalAgentAuditLogs, {
        workspaceId: owner.workspaceId,
        ownerId: owner.ownerId,
        action: entry.action as PersonalAgentAuditAction,
        actorSource: entry.actorSource,
        targetId: entry.targetId ?? null,
        outcome: entry.outcome,
        detailJson: entry.detail ?? null,
        createdAt: new Date(createdAtIso),
      }))
      .returning();
    return toAuditEvent(row!);
  }

  async function listAuditLogs(owner: PersonalAgentOwner, limit = 100): Promise<PersonalAgentRuntimeAuditEvent[]> {
    const safeLimit = Math.max(1, Math.min(MAX_PERSONAL_AGENT_AUDIT_LOGS, Math.floor(limit)));
    const rows = await db
      .select()
      .from(personalAgentAuditLogs)
      .where(ownerWhere(personalAgentAuditLogs, owner))
      .orderBy(desc(personalAgentAuditLogs.createdAt))
      .limit(safeLimit);
    return rows.map(toAuditEvent);
  }

  return {
    getProfile,
    updateProfile,
    listMessages,
    listAllMessages,
    listUncompactedMessages,
    countMessages,
    listMessagesPage,
    getMessageById,
    listMessagesAround,
    searchMessages,
    deleteMessage,
    purgeExpiredMessages,
    exportMessages,
    appendAuditLog,
    listAuditLogs,
    listCompactions,
    appendCompaction,
    appendMessage,
    toggleMessageReaction,
    listMemories,
    upsertMemory,
    deleteMemory,
    listActivities,
    upsertActivity,
    listSchedules,
    createSchedule,
    updateSchedule,
    deleteSchedule,
    getBriefPreferences,
    recordBriefFeedback,
  };
}
