/**
 * Atomic file-backed JSON store for Personal Agent state per (workspace, owner).
 *
 * Enforces bounded white-box memory budgets (`MAX_USER_PROFILE_CHARS` /
 * `MAX_WORKING_MEMORY_CHARS`), keeps a fast hot message window (`messages.json`),
 * and archives older messages losslessly into append-only `messages-archive.jsonl`.
 * Rolling summaries are maintained exclusively by `compaction.ts` in `compactions.json`
 * and `profile.compactedDigest`.
 */
import { randomUUID } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_PERSONAL_AGENT_NAME,
  DEFAULT_PERSONAL_AGENT_PERSONA,
  defaultPersonalAgentPersona,
  isStockPersonalAgentPersona,
  resolvePersonalAgentIdentity,
  MAX_ARCHIVE_EXPORT_MESSAGES,
  MAX_PERSONAL_AGENT_ACTIVITIES,
  MAX_PERSONAL_AGENT_AUDIT_LOGS,
  MAX_PERSONAL_AGENT_COMPACTIONS,
  MAX_PERSONAL_AGENT_MESSAGES,
  MAX_PERSONAL_AGENT_SCHEDULES,
  MAX_USER_PROFILE_CHARS,
  MAX_WORKING_MEMORY_CHARS,
  type PersonalAgentActivityItem,
  type PersonalAgentActivityKind,
  type PersonalAgentActivityStatus,
  type PersonalAgentAuditEvent,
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
  PersonalAgentStorePort,
} from './types.ts';

function safeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'default';
}

async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'ENOENT') return fallback;
    return fallback;
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  await rename(tmpPath, filePath);
  await chmod(filePath, 0o600).catch(() => {});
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

async function readArchiveMessages(filePath: string): Promise<PersonalAgentMessage[]> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'ENOENT') return [];
    return [];
  }
  const items: PersonalAgentMessage[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as PersonalAgentMessage;
      if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') {
        items.push(parsed);
      }
    } catch {
      // Skip malformed partial lines from unexpected crashes.
    }
  }
  return items;
}

async function appendArchiveMessages(filePath: string, items: readonly PersonalAgentMessage[]): Promise<void> {
  if (items.length === 0) return;
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const chunk = `${items.map((item) => JSON.stringify(item)).join('\n')}\n`;
  await appendFile(filePath, chunk, { encoding: 'utf8', mode: 0o600 });
  await chmod(filePath, 0o600).catch(() => {});
}

async function writeArchiveMessagesAtomic(filePath: string, items: readonly PersonalAgentMessage[]): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  const payload = items.length > 0 ? `${items.map((item) => JSON.stringify(item)).join('\n')}\n` : '';
  await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  await rename(tmpPath, filePath);
  await chmod(filePath, 0o600).catch(() => {});
}

function mergeChronologicalUnique(
  archived: readonly PersonalAgentMessage[],
  hot: readonly PersonalAgentMessage[],
): PersonalAgentMessage[] {
  const hotById = new Map<string, PersonalAgentMessage>();
  for (const msg of hot) {
    hotById.set(msg.id, msg);
  }
  const seen = new Set<string>();
  const out: PersonalAgentMessage[] = [];
  for (const msg of archived) {
    if (seen.has(msg.id)) continue;
    seen.add(msg.id);
    // Prefer hot copy if a rotation was interrupted before trimming `messages.json`.
    out.push(hotById.get(msg.id) ?? msg);
  }
  for (const msg of hot) {
    if (seen.has(msg.id)) continue;
    seen.add(msg.id);
    out.push(msg);
  }
  return out;
}

export function createLocalPersonalAgentStore(dataDir: string): PersonalAgentStorePort {
  const baseDir = path.join(dataDir, 'personal-agent');

  function ownerDir(owner: PersonalAgentOwner): string {
    return path.join(baseDir, `${safeSegment(owner.workspaceId)}_${safeSegment(owner.ownerId)}`);
  }

  function filesFor(owner: PersonalAgentOwner) {
    const dir = ownerDir(owner);
    return {
      profile: path.join(dir, 'profile.json'),
      messages: path.join(dir, 'messages.json'),
      archive: path.join(dir, 'messages-archive.jsonl'),
      compactions: path.join(dir, 'compactions.json'),
      audit: path.join(dir, 'audit.json'),
      memories: path.join(dir, 'memories.json'),
      activities: path.join(dir, 'activities.json'),
      schedules: path.join(dir, 'schedules.json'),
      briefPrefs: path.join(dir, 'brief-prefs.json'),
    };
  }

  async function getProfile(owner: PersonalAgentOwner): Promise<PersonalAgentProfile> {
    const f = filesFor(owner);
    const loaded = await readJsonFile<Partial<PersonalAgentProfile> | null>(f.profile, null);
    if (!loaded || typeof loaded !== 'object') return defaultProfile();
    return {
      ...resolvePersonalAgentIdentity(loaded),
      nameCustomized: loaded.nameCustomized === true,
      activeWorkerChatId: typeof loaded.activeWorkerChatId === 'string' && loaded.activeWorkerChatId.trim()
        ? loaded.activeWorkerChatId.trim()
        : null,
      compactedDigest: typeof loaded.compactedDigest === 'string' ? loaded.compactedDigest : null,
      compactedThroughMessageId: typeof loaded.compactedThroughMessageId === 'string' && loaded.compactedThroughMessageId.trim()
        ? loaded.compactedThroughMessageId.trim()
        : null,
      compactedMessageCount: typeof loaded.compactedMessageCount === 'number' && Number.isFinite(loaded.compactedMessageCount)
        ? Math.max(0, Math.floor(loaded.compactedMessageCount))
        : 0,
      compactionCount: typeof loaded.compactionCount === 'number' && Number.isFinite(loaded.compactionCount)
        ? Math.max(0, Math.floor(loaded.compactionCount))
        : 0,
      lastCompactedAt: typeof loaded.lastCompactedAt === 'string' ? loaded.lastCompactedAt : null,
      paused: Boolean(loaded.paused),
      proactivePushEnabled: loaded.proactivePushEnabled !== false,
      updatedAt: typeof loaded.updatedAt === 'string' ? loaded.updatedAt : new Date().toISOString(),
    };
  }

  async function updateProfile(
    owner: PersonalAgentOwner,
    patch: PersonalAgentProfileInternalPatch,
  ): Promise<PersonalAgentProfile> {
    const current = await getProfile(owner);
    const name = patch.name === undefined ? current.name : patch.name.trim().slice(0, 60) || DEFAULT_PERSONAL_AGENT_NAME;
    const persona = patch.persona === undefined ? current.persona : patch.persona.trim().slice(0, 2000);
    const next: PersonalAgentProfile = {
      ...current,
      name,
      nameCustomized: patch.name === undefined ? current.nameCustomized : Boolean(patch.name.trim()),
      persona: isStockPersonalAgentPersona(persona, current.name) ? defaultPersonalAgentPersona(name) : persona,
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
        ? { lastCompactedAt: patch.lastCompactedAt }
        : {}),
      ...(patch.paused !== undefined ? { paused: Boolean(patch.paused) } : {}),
      ...(patch.proactivePushEnabled !== undefined
        ? { proactivePushEnabled: Boolean(patch.proactivePushEnabled) }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    await writeJsonAtomic(filesFor(owner).profile, next);
    return next;
  }

  async function listMessages(owner: PersonalAgentOwner): Promise<PersonalAgentMessage[]> {
    const loaded = await readJsonFile<PersonalAgentMessage[]>(filesFor(owner).messages, []);
    return Array.isArray(loaded) ? loaded : [];
  }

  async function listAllMessages(owner: PersonalAgentOwner): Promise<PersonalAgentMessage[]> {
    const f = filesFor(owner);
    const [archived, hot] = await Promise.all([
      readArchiveMessages(f.archive),
      listMessages(owner),
    ]);
    if (archived.length === 0) return hot;
    return mergeChronologicalUnique(archived, hot);
  }

  async function countMessages(owner: PersonalAgentOwner): Promise<PersonalAgentMessageCounts> {
    const f = filesFor(owner);
    const [archived, hot] = await Promise.all([
      readArchiveMessages(f.archive),
      listMessages(owner),
    ]);
    if (archived.length === 0) {
      return { total: hot.length, archived: 0, hot: hot.length };
    }
    const merged = mergeChronologicalUnique(archived, hot);
    return {
      total: merged.length,
      archived: Math.max(0, merged.length - hot.length),
      hot: hot.length,
    };
  }

  async function listMessagesPage(
    owner: PersonalAgentOwner,
    opts?: { beforeId?: string; afterId?: string; limit?: number },
  ): Promise<PersonalAgentMessagesPage> {
    const all = await listAllMessages(owner);
    const rawLimit = typeof opts?.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 80;
    const limit = Math.max(1, Math.min(200, rawLimit));

    if (all.length === 0) {
      return { messages: [], hasMore: false, totalMessages: 0, oldestMessageId: null, newestMessageId: null };
    }

    let slice: PersonalAgentMessage[] = [];
    let hasMore = false;

    if (opts?.beforeId) {
      const idx = all.findIndex((m) => m.id === opts.beforeId);
      if (idx <= 0) {
        return {
          messages: [],
          hasMore: false,
          totalMessages: all.length,
          oldestMessageId: null,
          newestMessageId: null,
        };
      }
      const start = Math.max(0, idx - limit);
      slice = all.slice(start, idx);
      hasMore = start > 0;
    } else if (opts?.afterId) {
      const idx = all.findIndex((m) => m.id === opts.afterId);
      if (idx < 0 || idx >= all.length - 1) {
        return {
          messages: [],
          hasMore: false,
          totalMessages: all.length,
          oldestMessageId: null,
          newestMessageId: null,
        };
      }
      const start = idx + 1;
      const end = Math.min(all.length, start + limit);
      slice = all.slice(start, end);
      hasMore = end < all.length;
    } else {
      const start = Math.max(0, all.length - limit);
      slice = all.slice(start);
      hasMore = start > 0;
    }

    return {
      messages: slice,
      hasMore,
      totalMessages: all.length,
      oldestMessageId: slice[0]?.id ?? null,
      newestMessageId: slice[slice.length - 1]?.id ?? null,
    };
  }

  async function getMessageById(
    owner: PersonalAgentOwner,
    messageId: string,
  ): Promise<PersonalAgentMessage | null> {
    const id = messageId.trim();
    if (!id) return null;
    const hot = await listMessages(owner);
    const inHot = hot.find((m) => m.id === id);
    if (inHot) return inHot;
    const archived = await readArchiveMessages(filesFor(owner).archive);
    return archived.find((m) => m.id === id) ?? null;
  }

  async function listMessagesAround(
    owner: PersonalAgentOwner,
    messageId: string,
    radius = 6,
  ): Promise<PersonalAgentMessagesAroundResult> {
    const all = await listAllMessages(owner);
    const safeRadius = Math.max(1, Math.min(20, Math.floor(radius)));
    const idx = all.findIndex((m) => m.id === messageId.trim());
    if (idx < 0) {
      return {
        targetFound: false,
        messages: [],
        hasBefore: false,
        hasAfter: false,
        oldestMessageId: null,
        newestMessageId: null,
        totalMessages: all.length,
      };
    }
    const start = Math.max(0, idx - safeRadius);
    const end = Math.min(all.length, idx + safeRadius + 1);
    const slice = all.slice(start, end);
    return {
      targetFound: true,
      messages: slice,
      hasBefore: start > 0,
      hasAfter: end < all.length,
      oldestMessageId: slice[0]?.id ?? null,
      newestMessageId: slice[slice.length - 1]?.id ?? null,
      totalMessages: all.length,
    };
  }

  async function searchMessages(
    owner: PersonalAgentOwner,
    opts: PersonalAgentHistorySearchOptions,
  ): Promise<PersonalAgentHistoryHit[]> {
    const all = await listAllMessages(owner);
    return searchArchivedMessages(all, opts);
  }

  async function listUncompactedMessages(
    owner: PersonalAgentOwner,
    compactedThroughMessageId?: string | null,
    limit = 500,
  ): Promise<{ compactedCount: number; uncompacted: PersonalAgentMessage[] }> {
    const all = await listAllMessages(owner);
    const watermark = compactedThroughMessageId?.trim();
    if (!watermark) {
      return { compactedCount: 0, uncompacted: all.slice(-Math.max(1, limit)) };
    }
    const idx = all.findIndex((m) => m.id === watermark);
    if (idx < 0) {
      return { compactedCount: 0, uncompacted: all.slice(-Math.max(1, limit)) };
    }
    return {
      compactedCount: idx + 1,
      uncompacted: all.slice(idx + 1).slice(-Math.max(1, limit)),
    };
  }

  async function deleteMessage(owner: PersonalAgentOwner, messageId: string): Promise<boolean> {
    const id = messageId.trim();
    const f = filesFor(owner);
    const allBefore = await listAllMessages(owner);
    const idxInAll = allBefore.findIndex((m) => m.id === id);
    if (idxInAll < 0) return false;

    const hot = await listMessages(owner);
    const hotIdx = hot.findIndex((m) => m.id === id);
    if (hotIdx >= 0) {
      hot.splice(hotIdx, 1);
      await writeJsonAtomic(f.messages, hot);
    }
    const archived = await readArchiveMessages(f.archive);
    const archIdx = archived.findIndex((m) => m.id === id);
    if (archIdx >= 0) {
      archived.splice(archIdx, 1);
      await writeArchiveMessagesAtomic(f.archive, archived);
    }

    const profile = await getProfile(owner);
    if (profile.compactedThroughMessageId === id) {
      const prevId = idxInAll > 0 ? allBefore[idxInAll - 1]?.id ?? null : null;
      await updateProfile(owner, {
        compactedThroughMessageId: prevId,
        compactedMessageCount: Math.max(0, (profile.compactedMessageCount ?? 0) - 1),
      });
    }
    return true;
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
    const all = await listAllMessages(owner);
    const platformFilter = opts?.platform?.trim().toLowerCase() || '';
    const sinceMs = opts?.since ? Date.parse(opts.since) : Number.NaN;
    const untilMs = opts?.until ? Date.parse(opts.until) : Number.NaN;
    const filtered = all.filter((msg) => {
      if (platformFilter) {
        const msgPlatform = msg.source.platform?.toLowerCase() ?? '';
        if (msgPlatform !== platformFilter && msg.source.kind.toLowerCase() !== platformFilter) return false;
      }
      const createdMs = Date.parse(msg.createdAt);
      if (!Number.isNaN(sinceMs) && (Number.isNaN(createdMs) || createdMs < sinceMs)) return false;
      if (!Number.isNaN(untilMs) && (Number.isNaN(createdMs) || createdMs > untilMs)) return false;
      return true;
    });
    const totalMessages = filtered.length;
    let startIdx = 0;
    if (opts?.afterId) {
      const idx = filtered.findIndex((m) => m.id === opts.afterId);
      if (idx >= 0) startIdx = idx + 1;
    }
    const rawLimit = typeof opts?.limit === 'number' && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 1000;
    const limit = Math.max(1, Math.min(MAX_ARCHIVE_EXPORT_MESSAGES, rawLimit));
    const slice = filtered.slice(startIdx, startIdx + limit);
    const hasMore = startIdx + limit < totalMessages;
    return {
      messages: slice,
      hasMore,
      totalMessages,
      nextAfterMessageId: hasMore ? (slice[slice.length - 1]?.id ?? null) : null,
    };
  }

  async function listAuditLogs(owner: PersonalAgentOwner, limit = 100): Promise<PersonalAgentAuditEvent[]> {
    const loaded = await readJsonFile<PersonalAgentAuditEvent[]>(filesFor(owner).audit, []);
    if (!Array.isArray(loaded)) return [];
    const safeLimit = Math.max(1, Math.min(MAX_PERSONAL_AGENT_AUDIT_LOGS, Math.floor(limit)));
    return loaded.slice(0, safeLimit);
  }

  async function appendAuditLog(
    owner: PersonalAgentOwner,
    entry: Omit<PersonalAgentAuditEvent, 'id' | 'createdAt'> & { id?: string; createdAt?: string },
  ): Promise<PersonalAgentAuditEvent> {
    const f = filesFor(owner);
    const loaded = await readJsonFile<PersonalAgentAuditEvent[]>(f.audit, []);
    const current = Array.isArray(loaded) ? loaded : [];
    const record: PersonalAgentAuditEvent = {
      ...entry,
      id: entry.id ?? randomUUID(),
      createdAt: entry.createdAt ?? new Date().toISOString(),
    };
    current.unshift(record);
    if (current.length > MAX_PERSONAL_AGENT_AUDIT_LOGS) {
      current.length = MAX_PERSONAL_AGENT_AUDIT_LOGS;
    }
    await writeJsonAtomic(f.audit, current);
    return record;
  }

  async function listCompactions(owner: PersonalAgentOwner): Promise<PersonalAgentCompactionSummary[]> {
    const loaded = await readJsonFile<PersonalAgentCompactionSummary[]>(filesFor(owner).compactions, []);
    return Array.isArray(loaded) ? loaded : [];
  }

  async function appendCompaction(
    owner: PersonalAgentOwner,
    entry: Omit<PersonalAgentCompactionSummary, 'id' | 'createdAt'> & { id?: string; createdAt?: string },
  ): Promise<PersonalAgentCompactionSummary> {
    const f = filesFor(owner);
    const current = await listCompactions(owner);
    const record: PersonalAgentCompactionSummary = {
      ...entry,
      id: entry.id ?? randomUUID(),
      createdAt: entry.createdAt ?? new Date().toISOString(),
    };
    current.push(record);
    if (current.length > MAX_PERSONAL_AGENT_COMPACTIONS) {
      current.splice(0, current.length - MAX_PERSONAL_AGENT_COMPACTIONS);
    }
    await writeJsonAtomic(f.compactions, current);
    return record;
  }

  async function appendMessage(
    owner: PersonalAgentOwner,
    message: Omit<PersonalAgentMessage, 'id' | 'createdAt'> & { id?: string; createdAt?: string },
  ): Promise<PersonalAgentMessage> {
    const f = filesFor(owner);
    const current = await listMessages(owner);
    const record: PersonalAgentMessage = {
      ...message,
      id: message.id ?? randomUUID(),
      createdAt: message.createdAt ?? new Date().toISOString(),
    };
    current.push(record);

    if (current.length > MAX_PERSONAL_AGENT_MESSAGES) {
      const overflow = current.length - MAX_PERSONAL_AGENT_MESSAGES;
      const toArchive = current.splice(0, overflow);
      // Persist overflow to the lossless archive BEFORE trimming the hot window for crash safety.
      await appendArchiveMessages(f.archive, toArchive);
    }

    await writeJsonAtomic(f.messages, current);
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
    const applyToggle = (target: PersonalAgentMessage): PersonalAgentMessage => {
      const existing = Array.isArray(target.reactions) ? [...target.reactions] : [];
      const matchIndex = existing.findIndex((item) => item.emoji === emoji && item.by === by);
      if (matchIndex >= 0) {
        existing.splice(matchIndex, 1);
      } else {
        existing.push({
          emoji,
          by,
          createdAt: new Date().toISOString(),
        });
        if (existing.length > 8) {
          existing.splice(0, existing.length - 8);
        }
      }
      target.reactions = existing.length > 0 ? existing : undefined;
      return target;
    };

    const f = filesFor(owner);
    const current = await listMessages(owner);
    const hotTarget = current.find((msg) => msg.id === messageId);
    if (hotTarget) {
      applyToggle(hotTarget);
      await writeJsonAtomic(f.messages, current);
      return hotTarget;
    }

    const archived = await readArchiveMessages(f.archive);
    const archivedTarget = archived.find((msg) => msg.id === messageId);
    if (!archivedTarget) return null;
    applyToggle(archivedTarget);
    await writeArchiveMessagesAtomic(f.archive, archived);
    return archivedTarget;
  }

  async function listMemories(owner: PersonalAgentOwner): Promise<PersonalAgentMemoryItem[]> {
    const loaded = await readJsonFile<PersonalAgentMemoryItem[]>(filesFor(owner).memories, []);
    return Array.isArray(loaded) ? loaded : [];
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
    if (!key) {
      throw new CloudError('INVALID_ARGUMENT', 'Memory key is required.', { status: 400 });
    }
    if (!content) {
      throw new CloudError('INVALID_ARGUMENT', 'Memory content is required.', { status: 400 });
    }
    const items = await listMemories(owner);
    const normalizedKey = key.toLowerCase();
    const existingIdx = items.findIndex(
      (item) => item.scope === input.scope && item.key.toLowerCase() === normalizedKey,
    );
    const limit = input.scope === 'user_profile' ? MAX_USER_PROFILE_CHARS : MAX_WORKING_MEMORY_CHARS;
    const otherUsed = items.reduce((sum, item, idx) => {
      if (item.scope !== input.scope || idx === existingIdx) return sum;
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
    const now = new Date().toISOString();
    const saved: PersonalAgentMemoryItem = {
      id: existingIdx >= 0 ? items[existingIdx]!.id : randomUUID(),
      scope: input.scope,
      key,
      content,
      origin: input.origin ?? (existingIdx >= 0 ? items[existingIdx]!.origin : 'manual'),
      ...(input.sourceLabel ? { sourceLabel: input.sourceLabel } : existingIdx >= 0 && items[existingIdx]!.sourceLabel ? { sourceLabel: items[existingIdx]!.sourceLabel } : {}),
      updatedAt: now,
    };
    if (existingIdx >= 0) items[existingIdx] = saved;
    else items.push(saved);
    await writeJsonAtomic(filesFor(owner).memories, items);
    return saved;
  }

  async function deleteMemory(owner: PersonalAgentOwner, idOrKey: string): Promise<boolean> {
    const needle = idOrKey.trim().toLowerCase();
    if (!needle) return false;
    const items = await listMemories(owner);
    const next = items.filter(
      (item) => item.id.toLowerCase() !== needle && item.key.toLowerCase() !== needle,
    );
    if (next.length === items.length) return false;
    await writeJsonAtomic(filesFor(owner).memories, next);
    return true;
  }

  async function listActivities(owner: PersonalAgentOwner): Promise<PersonalAgentActivityItem[]> {
    const loaded = await readJsonFile<PersonalAgentActivityItem[]>(filesFor(owner).activities, []);
    if (!Array.isArray(loaded)) return [];
    return [...loaded].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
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
      platform?: ChannelPlatform;
    },
  ): Promise<PersonalAgentActivityItem> {
    const f = filesFor(owner);
    const current = await listActivities(owner);
    const now = new Date().toISOString();
    const id = input.id ?? randomUUID();
    const idx = current.findIndex((item) => item.id === id);
    const saved: PersonalAgentActivityItem = {
      id,
      kind: input.kind,
      title: input.title.trim().slice(0, 80) || 'Activity',
      summary: input.summary.trim().slice(0, 220),
      status: input.status,
      ...(input.chatId ? { chatId: input.chatId } : {}),
      ...(input.platform ? { platform: input.platform } : {}),
      createdAt: idx >= 0 ? current[idx]!.createdAt : now,
      updatedAt: now,
    };
    if (idx >= 0) current[idx] = saved;
    else current.unshift(saved);
    current.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    if (current.length > MAX_PERSONAL_AGENT_ACTIVITIES) {
      current.length = MAX_PERSONAL_AGENT_ACTIVITIES;
    }
    await writeJsonAtomic(f.activities, current);
    return saved;
  }

  async function listSchedules(owner: PersonalAgentOwner): Promise<PersonalAgentScheduledTask[]> {
    const loaded = await readJsonFile<PersonalAgentScheduledTask[]>(filesFor(owner).schedules, []);
    if (!Array.isArray(loaded)) return [];
    return [...loaded].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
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
      targetPlatform?: ChannelPlatform;
      nextRunAt?: string | null;
    },
  ): Promise<PersonalAgentScheduledTask> {
    const f = filesFor(owner);
    const current = await listSchedules(owner);
    if (current.length >= MAX_PERSONAL_AGENT_SCHEDULES) {
      throw new CloudError(
        'INVALID_ARGUMENT',
        `You can keep up to ${MAX_PERSONAL_AGENT_SCHEDULES} follow-up routines. Remove one before adding another.`,
        { status: 400 },
      );
    }
    const now = new Date().toISOString();
    const saved: PersonalAgentScheduledTask = {
      id: randomUUID(),
      title: input.title.trim().slice(0, 80) || 'Follow-up task',
      description: input.description.trim().slice(0, 240),
      prompt: input.prompt.trim().slice(0, 2000),
      kind: input.kind,
      cadence: input.cadence,
      scheduleLabel: input.scheduleLabel.trim().slice(0, 60) || input.cadence,
      status: input.status ?? 'active',
      ...(input.presetId ? { presetId: input.presetId } : {}),
      ...(input.targetPlatform ? { targetPlatform: input.targetPlatform } : {}),
      ...(input.nextRunAt !== undefined ? { nextRunAt: input.nextRunAt } : {}),
      runCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    current.unshift(saved);
    await writeJsonAtomic(f.schedules, current);
    return saved;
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
    const f = filesFor(owner);
    const current = await listSchedules(owner);
    const idx = current.findIndex((item) => item.id === id);
    if (idx < 0) return null;
    const prev = current[idx]!;
    const next: PersonalAgentScheduledTask = {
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
          ? { targetPlatform: patch.targetPlatform }
          : {}),
      ...(patch.lastRunAt !== undefined ? { lastRunAt: patch.lastRunAt } : {}),
      ...(patch.nextRunAt !== undefined ? { nextRunAt: patch.nextRunAt } : {}),
      ...(patch.runCount !== undefined ? { runCount: patch.runCount } : {}),
      ...(patch.lastWorkerChatId !== undefined ? { lastWorkerChatId: patch.lastWorkerChatId } : {}),
      ...(patch.lastResultSummary !== undefined ? { lastResultSummary: patch.lastResultSummary.slice(0, 260) } : {}),
      updatedAt: new Date().toISOString(),
    };
    current[idx] = next;
    await writeJsonAtomic(f.schedules, current);
    return next;
  }

  async function deleteSchedule(owner: PersonalAgentOwner, id: string): Promise<boolean> {
    const f = filesFor(owner);
    const current = await listSchedules(owner);
    const next = current.filter((item) => item.id !== id);
    if (next.length === current.length) return false;
    await writeJsonAtomic(f.schedules, next);
    return true;
  }

  async function getBriefPreferences(owner: PersonalAgentOwner): Promise<PersonalAgentBriefPreferences> {
    const loaded = await readJsonFile<Partial<PersonalAgentBriefPreferences> | null>(filesFor(owner).briefPrefs, null);
    if (!loaded || typeof loaded !== 'object') {
      return { dismissedIds: [], feedback: {} };
    }
    return {
      dismissedIds: Array.isArray(loaded.dismissedIds) ? loaded.dismissedIds.filter((x): x is string => typeof x === 'string') : [],
      feedback: loaded.feedback && typeof loaded.feedback === 'object' ? { ...loaded.feedback } : {},
    };
  }

  async function recordBriefFeedback(
    owner: PersonalAgentOwner,
    briefId: string,
    feedback: PersonalAgentBriefFeedback,
  ): Promise<PersonalAgentBriefPreferences> {
    const prefs = await getBriefPreferences(owner);
    if (feedback === 'dismiss') {
      if (!prefs.dismissedIds.includes(briefId)) {
        prefs.dismissedIds.push(briefId);
        if (prefs.dismissedIds.length > 200) prefs.dismissedIds = prefs.dismissedIds.slice(-200);
      }
    } else {
      prefs.feedback[briefId] = feedback;
    }
    await writeJsonAtomic(filesFor(owner).briefPrefs, prefs);
    return prefs;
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
