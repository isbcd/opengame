/**
 * Atomic file-backed JSON store for Personal Agent state per (workspace, owner).
 *
 * Enforces bounded white-box memory budgets (`MAX_USER_PROFILE_CHARS` /
 * `MAX_WORKING_MEMORY_CHARS`) and compacts overflowing messages into
 * `profile.compactedDigest` so the single timeline stays fast and bounded.
 */
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_PERSONAL_AGENT_NAME,
  DEFAULT_PERSONAL_AGENT_PERSONA,
  MAX_PERSONAL_AGENT_ACTIVITIES,
  MAX_PERSONAL_AGENT_MESSAGES,
  MAX_PERSONAL_AGENT_SCHEDULES,
  MAX_USER_PROFILE_CHARS,
  MAX_WORKING_MEMORY_CHARS,
  type PersonalAgentActivityItem,
  type PersonalAgentActivityKind,
  type PersonalAgentActivityStatus,
  type PersonalAgentBriefFeedback,
  type PersonalAgentMemoryItem,
  type PersonalAgentMemoryScope,
  type PersonalAgentMessage,
  type PersonalAgentProfile,
  type PersonalAgentScheduleCadence,
  type PersonalAgentScheduleKind,
  type PersonalAgentSchedulePatchInput,
  type PersonalAgentScheduleStatus,
  type PersonalAgentScheduledTask,
} from '../../shared/personal-agent.ts';
import type { ChannelPlatform } from '../../shared/channels.ts';
import { CloudError } from '../contracts/errors.ts';
import type {
  PersonalAgentBriefPreferences,
  PersonalAgentOwner,
  PersonalAgentStorePort,
} from './types.ts';

const MAX_COMPACTED_DIGEST_CHARS = 1600;
const LEGACY_DEFAULT_AGENT_NAME = 'Personal Agent';

function normalizeAgentName(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_PERSONAL_AGENT_NAME;
  const trimmed = raw.trim().slice(0, 60);
  if (!trimmed || trimmed === LEGACY_DEFAULT_AGENT_NAME) return DEFAULT_PERSONAL_AGENT_NAME;
  return trimmed;
}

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
    paused: false,
    persona: DEFAULT_PERSONAL_AGENT_PERSONA,
    proactivePushEnabled: true,
    updatedAt: new Date().toISOString(),
  };
}

function compactDroppedMessages(
  existingDigest: string | null,
  dropped: readonly PersonalAgentMessage[],
): string {
  const lines: string[] = [];
  if (existingDigest?.trim()) lines.push(existingDigest.trim());
  for (const msg of dropped) {
    const tag = msg.source.kind === 'channel'
      ? `${msg.source.platform ?? 'channel'}`
      : msg.source.kind;
    const text = msg.text.replace(/\s+/g, ' ').trim().slice(0, 140);
    if (text) lines.push(`[${tag}/${msg.role}] ${text}`);
  }
  const combined = lines.join('\n');
  if (combined.length <= MAX_COMPACTED_DIGEST_CHARS) return combined;
  return combined.slice(combined.length - MAX_COMPACTED_DIGEST_CHARS);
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
      name: normalizeAgentName(loaded.name),
      activeWorkerChatId: typeof loaded.activeWorkerChatId === 'string' && loaded.activeWorkerChatId.trim()
        ? loaded.activeWorkerChatId.trim()
        : null,
      compactedDigest: typeof loaded.compactedDigest === 'string' ? loaded.compactedDigest : null,
      paused: Boolean(loaded.paused),
      persona: typeof loaded.persona === 'string' && loaded.persona.trim()
        ? loaded.persona.trim().slice(0, 2000)
        : DEFAULT_PERSONAL_AGENT_PERSONA,
      proactivePushEnabled: loaded.proactivePushEnabled !== false,
      updatedAt: typeof loaded.updatedAt === 'string' ? loaded.updatedAt : new Date().toISOString(),
    };
  }

  async function updateProfile(
    owner: PersonalAgentOwner,
    patch: {
      name?: string;
      activeWorkerChatId?: string | null;
      compactedDigest?: string | null;
      paused?: boolean;
      persona?: string;
      proactivePushEnabled?: boolean;
    },
  ): Promise<PersonalAgentProfile> {
    const current = await getProfile(owner);
    const next: PersonalAgentProfile = {
      ...current,
      ...(patch.name !== undefined
        ? { name: patch.name.trim().slice(0, 60) || DEFAULT_PERSONAL_AGENT_NAME }
        : {}),
      ...(patch.activeWorkerChatId !== undefined
        ? { activeWorkerChatId: patch.activeWorkerChatId ? patch.activeWorkerChatId.trim() : null }
        : {}),
      ...(patch.compactedDigest !== undefined ? { compactedDigest: patch.compactedDigest } : {}),
      ...(patch.paused !== undefined ? { paused: Boolean(patch.paused) } : {}),
      ...(patch.persona !== undefined
        ? { persona: patch.persona.trim().slice(0, 2000) || DEFAULT_PERSONAL_AGENT_PERSONA }
        : {}),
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
      const dropped = current.splice(0, overflow);
      const profile = await getProfile(owner);
      const compactedDigest = compactDroppedMessages(profile.compactedDigest, dropped);
      await updateProfile(owner, { compactedDigest });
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
    const f = filesFor(owner);
    const current = await listMessages(owner);
    const target = current.find((msg) => msg.id === messageId);
    if (!target) return null;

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
    await writeJsonAtomic(f.messages, current);
    return target;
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
