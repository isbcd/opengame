/**
 * Pure in-memory Personal Agent store for deterministic unit & strategy tests.
 *
 * Mirrors the exact multi-tenant scoping, monotonic `seq` ordering, >200 hot/
 * archived message split, soft-delete & TTL purge with compaction-watermark
 * repair, and white-box memory budget enforcement of `pg-store.ts` with zero
 * filesystem I/O.
 */
import { randomUUID } from 'node:crypto';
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
import { searchArchivedMessages } from './archive-search.ts';
import type {
  PersonalAgentBriefPreferences,
  PersonalAgentExportOptions,
  PersonalAgentHistorySearchOptions,
  PersonalAgentMessageCounts,
  PersonalAgentOwner,
  PersonalAgentProfileInternalPatch,
  PersonalAgentRuntimeAuditEvent,
  PersonalAgentStorePort,
} from './types.ts';

type StoredMessageRow = {
  seq: number;
  deletedAt: string | null;
  message: PersonalAgentMessage;
};

type OwnerBucket = {
  profile: PersonalAgentProfile;
  nextSeq: number;
  messages: StoredMessageRow[];
  compactions: PersonalAgentCompactionSummary[];
  memories: PersonalAgentMemoryItem[];
  activities: PersonalAgentActivityItem[];
  schedules: PersonalAgentScheduledTask[];
  briefPrefs: PersonalAgentBriefPreferences;
  auditLogs: PersonalAgentRuntimeAuditEvent[];
};

function defaultProfile(): PersonalAgentProfile {
  return {
    name: DEFAULT_PERSONAL_AGENT_NAME,
    nameCustomized: false,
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

function ownerKey(owner: PersonalAgentOwner): string {
  return `${owner.workspaceId}::${owner.ownerId}`;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export function createMemoryPersonalAgentStore(): PersonalAgentStorePort {
  const buckets = new Map<string, OwnerBucket>();

  function getBucket(owner: PersonalAgentOwner): OwnerBucket {
    const key = ownerKey(owner);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        profile: defaultProfile(),
        nextSeq: 1,
        messages: [],
        compactions: [],
        memories: [],
        activities: [],
        schedules: [],
        briefPrefs: { dismissedIds: [], feedback: {} },
        auditLogs: [],
      };
      buckets.set(key, bucket);
    }
    return bucket;
  }

  function activeRows(bucket: OwnerBucket): StoredMessageRow[] {
    return bucket.messages.filter((row) => row.deletedAt === null);
  }

  async function getProfile(owner: PersonalAgentOwner): Promise<PersonalAgentProfile> {
    const bucket = buckets.get(ownerKey(owner));
    if (!bucket) return defaultProfile();
    return clone({
      ...bucket.profile,
      ...resolvePersonalAgentIdentity({
        name: bucket.profile.name,
        nameCustomized: bucket.profile.nameCustomized,
        persona: bucket.profile.persona,
      }),
    });
  }

  async function updateProfile(
    owner: PersonalAgentOwner,
    patch: PersonalAgentProfileInternalPatch,
  ): Promise<PersonalAgentProfile> {
    const bucket = getBucket(owner);
    const current = bucket.profile;
    const name = patch.name === undefined ? current.name : patch.name.trim().slice(0, 60) || DEFAULT_PERSONAL_AGENT_NAME;
    const persona = patch.persona === undefined ? current.persona ?? DEFAULT_PERSONAL_AGENT_PERSONA : patch.persona.trim().slice(0, 2000);
    const nextPersona = isStockPersonalAgentPersona(persona, current.name)
      ? defaultPersonalAgentPersona(name)
      : persona;

    bucket.profile = {
      ...current,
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
      ...(patch.lastCompactedAt !== undefined ? { lastCompactedAt: patch.lastCompactedAt } : {}),
      ...(patch.paused !== undefined ? { paused: Boolean(patch.paused) } : {}),
      ...(patch.proactivePushEnabled !== undefined
        ? { proactivePushEnabled: Boolean(patch.proactivePushEnabled) }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    return getProfile(owner);
  }

  async function listMessages(owner: PersonalAgentOwner): Promise<PersonalAgentMessage[]> {
    const rows = activeRows(getBucket(owner));
    return rows.slice(-MAX_PERSONAL_AGENT_MESSAGES).map((row) => clone(row.message));
  }

  async function listAllMessages(owner: PersonalAgentOwner): Promise<PersonalAgentMessage[]> {
    return activeRows(getBucket(owner)).map((row) => clone(row.message));
  }

  async function listUncompactedMessages(
    owner: PersonalAgentOwner,
    compactedThroughMessageId?: string | null,
    limit = 500,
  ): Promise<{ compactedCount: number; uncompacted: PersonalAgentMessage[] }> {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)));
    const rows = activeRows(getBucket(owner));
    const watermark = compactedThroughMessageId?.trim() || null;
    if (!watermark) {
      return {
        compactedCount: 0,
        uncompacted: rows.slice(0, safeLimit).map((row) => clone(row.message)),
      };
    }
    const idx = rows.findIndex((row) => row.message.id === watermark);
    if (idx < 0) {
      return {
        compactedCount: 0,
        uncompacted: rows.slice(0, safeLimit).map((row) => clone(row.message)),
      };
    }
    return {
      compactedCount: idx + 1,
      uncompacted: rows.slice(idx + 1, idx + 1 + safeLimit).map((row) => clone(row.message)),
    };
  }

  async function countMessages(owner: PersonalAgentOwner): Promise<PersonalAgentMessageCounts> {
    const total = activeRows(getBucket(owner)).length;
    const hot = Math.min(total, MAX_PERSONAL_AGENT_MESSAGES);
    return { total, hot, archived: Math.max(0, total - hot) };
  }

  async function listMessagesPage(
    owner: PersonalAgentOwner,
    opts?: { beforeId?: string; afterId?: string; limit?: number },
  ): Promise<PersonalAgentMessagesPage> {
    const rawLimit = typeof opts?.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 80;
    const limit = Math.max(1, Math.min(200, rawLimit));
    const rows = activeRows(getBucket(owner));
    const totalMessages = rows.length;
    if (totalMessages === 0) {
      return { messages: [], hasMore: false, totalMessages: 0, oldestMessageId: null, newestMessageId: null };
    }

    if (opts?.beforeId) {
      const idx = rows.findIndex((row) => row.message.id === opts.beforeId);
      if (idx <= 0) {
        return { messages: [], hasMore: false, totalMessages, oldestMessageId: null, newestMessageId: null };
      }
      const start = Math.max(0, idx - limit);
      const slice = rows.slice(start, idx).map((row) => clone(row.message));
      return {
        messages: slice,
        hasMore: start > 0,
        totalMessages,
        oldestMessageId: slice[0]?.id ?? null,
        newestMessageId: slice[slice.length - 1]?.id ?? null,
      };
    }

    if (opts?.afterId) {
      const idx = rows.findIndex((row) => row.message.id === opts.afterId);
      if (idx < 0 || idx >= rows.length - 1) {
        return { messages: [], hasMore: false, totalMessages, oldestMessageId: null, newestMessageId: null };
      }
      const end = Math.min(rows.length, idx + 1 + limit);
      const slice = rows.slice(idx + 1, end).map((row) => clone(row.message));
      return {
        messages: slice,
        hasMore: end < rows.length,
        totalMessages,
        oldestMessageId: slice[0]?.id ?? null,
        newestMessageId: slice[slice.length - 1]?.id ?? null,
      };
    }

    const start = Math.max(0, rows.length - limit);
    const slice = rows.slice(start).map((row) => clone(row.message));
    return {
      messages: slice,
      hasMore: start > 0,
      totalMessages,
      oldestMessageId: slice[0]?.id ?? null,
      newestMessageId: slice[slice.length - 1]?.id ?? null,
    };
  }

  async function getMessageById(
    owner: PersonalAgentOwner,
    messageId: string,
  ): Promise<PersonalAgentMessage | null> {
    const id = messageId.trim();
    const row = activeRows(getBucket(owner)).find((r) => r.message.id === id);
    return row ? clone(row.message) : null;
  }

  async function listMessagesAround(
    owner: PersonalAgentOwner,
    messageId: string,
    radius = 6,
  ): Promise<PersonalAgentMessagesAroundResult> {
    const rows = activeRows(getBucket(owner));
    const totalMessages = rows.length;
    const safeRadius = Math.max(1, Math.min(20, Math.floor(radius)));
    const idx = rows.findIndex((r) => r.message.id === messageId.trim());
    if (idx < 0) {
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
    const start = Math.max(0, idx - safeRadius);
    const end = Math.min(rows.length, idx + safeRadius + 1);
    const messages = rows.slice(start, end).map((r) => clone(r.message));
    return {
      targetFound: true,
      messages,
      hasBefore: start > 0,
      hasAfter: end < rows.length,
      oldestMessageId: messages[0]?.id ?? null,
      newestMessageId: messages[messages.length - 1]?.id ?? null,
      totalMessages,
    };
  }

  async function searchMessages(
    owner: PersonalAgentOwner,
    opts: PersonalAgentHistorySearchOptions,
  ): Promise<PersonalAgentHistoryHit[]> {
    const candidates = activeRows(getBucket(owner)).map((r) => r.message);
    return searchArchivedMessages(candidates, opts);
  }

  function repairWatermarkAfterDeletion(bucket: OwnerBucket, deletedWatermarkSeq: number | null): void {
    const watermarkId = bucket.profile.compactedThroughMessageId;
    if (!watermarkId) return;

    const remaining = activeRows(bucket);
    if (deletedWatermarkSeq !== null) {
      const prev = remaining.filter((r) => r.seq < deletedWatermarkSeq).at(-1);
      if (prev) {
        const count = remaining.filter((r) => r.seq <= prev.seq).length;
        bucket.profile = {
          ...bucket.profile,
          compactedThroughMessageId: prev.message.id,
          compactedMessageCount: count,
          updatedAt: new Date().toISOString(),
        };
      } else {
        bucket.profile = {
          ...bucket.profile,
          compactedThroughMessageId: null,
          compactedMessageCount: 0,
          updatedAt: new Date().toISOString(),
        };
      }
      return;
    }

    const surviving = remaining.find((r) => r.message.id === watermarkId);
    if (surviving) {
      const count = remaining.filter((r) => r.seq <= surviving.seq).length;
      if (count !== (bucket.profile.compactedMessageCount ?? 0)) {
        bucket.profile = {
          ...bucket.profile,
          compactedMessageCount: count,
          updatedAt: new Date().toISOString(),
        };
      }
    }
  }

  async function deleteMessage(owner: PersonalAgentOwner, messageId: string): Promise<boolean> {
    const bucket = getBucket(owner);
    const id = messageId.trim();
    const target = bucket.messages.find((r) => r.deletedAt === null && r.message.id === id);
    if (!target) return false;

    target.deletedAt = new Date().toISOString();
    if (bucket.profile.compactedThroughMessageId === id) {
      repairWatermarkAfterDeletion(bucket, target.seq);
    } else {
      repairWatermarkAfterDeletion(bucket, null);
    }
    return true;
  }

  async function purgeExpiredMessages(owner: PersonalAgentOwner, olderThanIso: string): Promise<number> {
    const cutoffMs = Date.parse(olderThanIso);
    if (Number.isNaN(cutoffMs)) {
      throw new CloudError('INVALID_ARGUMENT', 'olderThanIso must be a valid ISO-8601 timestamp.', { status: 400 });
    }
    const bucket = getBucket(owner);
    const nowIso = new Date().toISOString();
    let purgedCount = 0;
    let expiredWatermarkSeq: number | null = null;

    for (const row of bucket.messages) {
      if (row.deletedAt !== null) continue;
      const createdMs = Date.parse(row.message.createdAt);
      if (!Number.isNaN(createdMs) && createdMs < cutoffMs) {
        row.deletedAt = nowIso;
        purgedCount += 1;
        if (row.message.id === bucket.profile.compactedThroughMessageId) {
          expiredWatermarkSeq = row.seq;
        }
      }
    }

    if (purgedCount > 0) {
      repairWatermarkAfterDeletion(bucket, expiredWatermarkSeq);
    }
    return purgedCount;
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
    const sinceMs = opts?.since && !Number.isNaN(Date.parse(opts.since)) ? Date.parse(opts.since) : null;
    const untilMs = opts?.until && !Number.isNaN(Date.parse(opts.until)) ? Date.parse(opts.until) : null;
    const platformFilter = opts?.platform?.trim().toLowerCase() || null;

    const filtered = activeRows(getBucket(owner)).filter(({ message }) => {
      if (platformFilter) {
        const p = (message.source.platform ?? '').toLowerCase();
        const k = message.source.kind.toLowerCase();
        if (p !== platformFilter && k !== platformFilter) return false;
      }
      const createdMs = Date.parse(message.createdAt);
      if (sinceMs !== null && !Number.isNaN(createdMs) && createdMs < sinceMs) return false;
      if (untilMs !== null && !Number.isNaN(createdMs) && createdMs > untilMs) return false;
      return true;
    });

    const totalMessages = filtered.length;
    let startIdx = 0;
    if (opts?.afterId) {
      const afterIdx = filtered.findIndex((r) => r.message.id === opts.afterId);
      if (afterIdx >= 0) startIdx = afterIdx + 1;
    }

    const slice = filtered.slice(startIdx, startIdx + limit).map((r) => clone(r.message));
    const hasMore = startIdx + limit < filtered.length;
    return {
      messages: slice,
      hasMore,
      totalMessages,
      nextAfterMessageId: hasMore ? (slice[slice.length - 1]?.id ?? null) : null,
    };
  }

  async function appendMessage(
    owner: PersonalAgentOwner,
    message: Omit<PersonalAgentMessage, 'id' | 'createdAt'> & { id?: string; createdAt?: string },
  ): Promise<PersonalAgentMessage> {
    const bucket = getBucket(owner);
    const record: PersonalAgentMessage = clone({
      ...message,
      id: message.id ?? randomUUID(),
      createdAt: message.createdAt ?? new Date().toISOString(),
    });
    bucket.messages.push({
      seq: bucket.nextSeq++,
      deletedAt: null,
      message: record,
    });
    return clone(record);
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
    const row = activeRows(getBucket(owner)).find((r) => r.message.id === messageId);
    if (!row) return null;

    const existing = Array.isArray(row.message.reactions) ? [...row.message.reactions] : [];
    const matchIndex = existing.findIndex((item) => item.emoji === emoji && item.by === by);
    if (matchIndex >= 0) {
      existing.splice(matchIndex, 1);
    } else {
      existing.push({ emoji, by, createdAt: new Date().toISOString() });
      if (existing.length > 8) existing.splice(0, existing.length - 8);
    }
    row.message.reactions = existing.length > 0 ? existing : undefined;
    return clone(row.message);
  }

  async function listCompactions(owner: PersonalAgentOwner): Promise<PersonalAgentCompactionSummary[]> {
    return getBucket(owner).compactions.slice(-MAX_PERSONAL_AGENT_COMPACTIONS).map(clone);
  }

  async function appendCompaction(
    owner: PersonalAgentOwner,
    entry: Omit<PersonalAgentCompactionSummary, 'id' | 'createdAt'> & { id?: string; createdAt?: string },
  ): Promise<PersonalAgentCompactionSummary> {
    const bucket = getBucket(owner);
    const record: PersonalAgentCompactionSummary = {
      ...entry,
      id: entry.id ?? randomUUID(),
      createdAt: entry.createdAt ?? new Date().toISOString(),
    };
    bucket.compactions.push(record);
    if (bucket.compactions.length > MAX_PERSONAL_AGENT_COMPACTIONS) {
      bucket.compactions = bucket.compactions.slice(-MAX_PERSONAL_AGENT_COMPACTIONS);
    }
    return clone(record);
  }

  async function listMemories(owner: PersonalAgentOwner): Promise<PersonalAgentMemoryItem[]> {
    return getBucket(owner).memories.map(clone);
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
    const bucket = getBucket(owner);
    const key = input.key.trim().slice(0, 80);
    const content = input.content.trim();
    if (!key) throw new CloudError('INVALID_ARGUMENT', 'Memory key is required.', { status: 400 });
    if (!content) throw new CloudError('INVALID_ARGUMENT', 'Memory content is required.', { status: 400 });

    const keyLower = key.toLowerCase();
    const existingIdx = bucket.memories.findIndex(
      (m) => m.scope === input.scope && m.key.toLowerCase() === keyLower,
    );
    const existing = existingIdx >= 0 ? bucket.memories[existingIdx] : undefined;
    const limit = input.scope === 'user_profile' ? MAX_USER_PROFILE_CHARS : MAX_WORKING_MEMORY_CHARS;
    const otherUsed = bucket.memories.reduce((sum, item) => {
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

    const record: PersonalAgentMemoryItem = {
      id: existing?.id ?? randomUUID(),
      scope: input.scope,
      key,
      content,
      origin: input.origin ?? existing?.origin ?? 'manual',
      ...(input.sourceLabel ?? existing?.sourceLabel ? { sourceLabel: input.sourceLabel ?? existing?.sourceLabel } : {}),
      updatedAt: new Date().toISOString(),
    };
    if (existingIdx >= 0) {
      bucket.memories[existingIdx] = record;
    } else {
      bucket.memories.push(record);
    }
    return clone(record);
  }

  async function deleteMemory(owner: PersonalAgentOwner, idOrKey: string): Promise<boolean> {
    const bucket = getBucket(owner);
    const needle = idOrKey.trim().toLowerCase();
    if (!needle) return false;
    const before = bucket.memories.length;
    bucket.memories = bucket.memories.filter(
      (m) => m.id.toLowerCase() !== needle && m.key.toLowerCase() !== needle,
    );
    return bucket.memories.length < before;
  }

  async function listActivities(owner: PersonalAgentOwner): Promise<PersonalAgentActivityItem[]> {
    return [...getBucket(owner).activities]
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, MAX_PERSONAL_AGENT_ACTIVITIES)
      .map(clone);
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
    const bucket = getBucket(owner);
    const id = input.id ?? randomUUID();
    const nowIso = new Date().toISOString();
    const title = input.title.trim().slice(0, 80) || 'Activity';
    const summary = input.summary.trim().slice(0, 220);
    const existingIdx = bucket.activities.findIndex((a) => a.id === id);
    const record: PersonalAgentActivityItem = {
      id,
      kind: input.kind,
      title,
      summary,
      status: input.status,
      ...(input.chatId ? { chatId: input.chatId } : {}),
      ...(input.platform ? { platform: input.platform as ChannelPlatform } : {}),
      createdAt: existingIdx >= 0 ? bucket.activities[existingIdx]!.createdAt : nowIso,
      updatedAt: nowIso,
    };
    if (existingIdx >= 0) {
      bucket.activities[existingIdx] = record;
    } else {
      bucket.activities.unshift(record);
      if (bucket.activities.length > MAX_PERSONAL_AGENT_ACTIVITIES) {
        bucket.activities = bucket.activities.slice(0, MAX_PERSONAL_AGENT_ACTIVITIES);
      }
    }
    return clone(record);
  }

  async function listSchedules(owner: PersonalAgentOwner): Promise<PersonalAgentScheduledTask[]> {
    return [...getBucket(owner).schedules]
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, MAX_PERSONAL_AGENT_SCHEDULES)
      .map(clone);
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
    const bucket = getBucket(owner);
    if (bucket.schedules.length >= MAX_PERSONAL_AGENT_SCHEDULES) {
      throw new CloudError(
        'INVALID_ARGUMENT',
        `You can keep up to ${MAX_PERSONAL_AGENT_SCHEDULES} follow-up routines. Remove one before adding another.`,
        { status: 400 },
      );
    }
    const nowIso = new Date().toISOString();
    const record: PersonalAgentScheduledTask = {
      id: randomUUID(),
      ...(input.presetId ? { presetId: input.presetId } : {}),
      title: input.title.trim().slice(0, 80) || 'Follow-up task',
      description: input.description.trim().slice(0, 240),
      prompt: input.prompt.trim().slice(0, 2000),
      kind: input.kind,
      cadence: input.cadence,
      scheduleLabel: input.scheduleLabel.trim().slice(0, 60) || input.cadence,
      status: input.status ?? 'active',
      ...(input.targetPlatform ? { targetPlatform: input.targetPlatform as ChannelPlatform } : {}),
      nextRunAt: input.nextRunAt ?? null,
      runCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    bucket.schedules.unshift(record);
    return clone(record);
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
    const bucket = getBucket(owner);
    const idx = bucket.schedules.findIndex((s) => s.id === id);
    if (idx < 0) return null;
    const prev = bucket.schedules[idx]!;
    const updated: PersonalAgentScheduledTask = {
      ...prev,
      ...(patch.title !== undefined ? { title: patch.title.trim().slice(0, 80) || prev.title } : {}),
      ...(patch.description !== undefined ? { description: patch.description.trim().slice(0, 240) } : {}),
      ...(patch.prompt !== undefined ? { prompt: patch.prompt.trim().slice(0, 2000) || prev.prompt } : {}),
      ...(patch.cadence !== undefined ? { cadence: patch.cadence } : {}),
      ...(patch.scheduleLabel !== undefined ? { scheduleLabel: patch.scheduleLabel.trim().slice(0, 60) || prev.scheduleLabel } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.targetPlatform === null
        ? { targetPlatform: undefined }
        : patch.targetPlatform !== undefined
          ? { targetPlatform: patch.targetPlatform as ChannelPlatform }
          : {}),
      ...(patch.lastRunAt !== undefined ? { lastRunAt: patch.lastRunAt } : {}),
      ...(patch.nextRunAt !== undefined ? { nextRunAt: patch.nextRunAt } : {}),
      ...(patch.runCount !== undefined ? { runCount: patch.runCount } : {}),
      ...(patch.lastWorkerChatId !== undefined ? { lastWorkerChatId: patch.lastWorkerChatId } : {}),
      ...(patch.lastResultSummary !== undefined ? { lastResultSummary: patch.lastResultSummary.slice(0, 260) } : {}),
      updatedAt: new Date().toISOString(),
    };
    bucket.schedules[idx] = updated;
    return clone(updated);
  }

  async function deleteSchedule(owner: PersonalAgentOwner, id: string): Promise<boolean> {
    const bucket = getBucket(owner);
    const before = bucket.schedules.length;
    bucket.schedules = bucket.schedules.filter((s) => s.id !== id);
    return bucket.schedules.length < before;
  }

  async function getBriefPreferences(owner: PersonalAgentOwner): Promise<PersonalAgentBriefPreferences> {
    return clone(getBucket(owner).briefPrefs);
  }

  async function recordBriefFeedback(
    owner: PersonalAgentOwner,
    briefId: string,
    feedback: PersonalAgentBriefFeedback,
  ): Promise<PersonalAgentBriefPreferences> {
    const bucket = getBucket(owner);
    if (feedback === 'dismiss') {
      if (!bucket.briefPrefs.dismissedIds.includes(briefId)) {
        bucket.briefPrefs.dismissedIds.push(briefId);
        if (bucket.briefPrefs.dismissedIds.length > 200) {
          bucket.briefPrefs.dismissedIds = bucket.briefPrefs.dismissedIds.slice(-200);
        }
      }
    } else {
      bucket.briefPrefs.feedback[briefId] = feedback;
    }
    return clone(bucket.briefPrefs);
  }

  async function appendAuditLog(
    owner: PersonalAgentOwner,
    entry: Omit<PersonalAgentRuntimeAuditEvent, 'id' | 'createdAt'> & { id?: string; createdAt?: string },
  ): Promise<PersonalAgentRuntimeAuditEvent> {
    const bucket = getBucket(owner);
    const record: PersonalAgentRuntimeAuditEvent = {
      ...entry,
      id: entry.id ?? randomUUID(),
      createdAt: entry.createdAt ?? new Date().toISOString(),
    };
    bucket.auditLogs.unshift(record);
    if (bucket.auditLogs.length > MAX_PERSONAL_AGENT_AUDIT_LOGS) {
      bucket.auditLogs = bucket.auditLogs.slice(0, MAX_PERSONAL_AGENT_AUDIT_LOGS);
    }
    return clone(record);
  }

  async function listAuditLogs(owner: PersonalAgentOwner, limit = 100): Promise<PersonalAgentRuntimeAuditEvent[]> {
    const safeLimit = Math.max(1, Math.min(MAX_PERSONAL_AGENT_AUDIT_LOGS, Math.floor(limit)));
    return getBucket(owner).auditLogs.slice(0, safeLimit).map(clone);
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
