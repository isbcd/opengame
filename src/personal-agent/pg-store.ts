/**
 * PostgreSQL-backed Personal Agent store using Drizzle ORM.
 *
 * Every query is strictly scoped to `(workspaceId, ownerId)` for multi-tenant
 * isolation. Message archive queries, pagination, search, soft deletion, and
 * 90-day TTL purge live in `pg-store-messages.ts`.
 */
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  and,
  asc,
  desc,
  eq,
  or,
  sql,
} from 'drizzle-orm';
import type { ChannelPlatform } from '../../shared/channels.ts';
import {
  DEFAULT_PERSONAL_AGENT_PERSONA,
  resolvePersonalAgentIdentity,
  type PersonalAgentActivityItem,
  type PersonalAgentActivityKind,
  type PersonalAgentActivityStatus,
  type PersonalAgentAuditAction,
  type PersonalAgentBriefFeedback,
  type PersonalAgentCompactionSummary,
  type PersonalAgentMemoryItem,
  type PersonalAgentMemoryScope,
  type PersonalAgentProfile,
  type PersonalAgentScheduleCadence,
  type PersonalAgentScheduleKind,
  type PersonalAgentSchedulePatchInput,
  type PersonalAgentScheduleStatus,
  type PersonalAgentScheduledTask,
} from '../../shared/personal-agent.ts';
import type { Database } from '../db/client.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import {
  personalAgentActivities,
  personalAgentAuditLogs,
  personalAgentCompactions,
  personalAgentMemories,
  personalAgentProfiles,
  personalAgentSchedules,
} from '../db/schema/personal-agent.ts';
import { createPgPersonalAgentMessageOps } from './pg-store-messages.ts';
import {
  applyBriefFeedbackToPrefs,
  assertScheduleCapacity,
  buildNormalizedProfilePatch,
  computePgLockRetryDelayMs,
  createDefaultPersonalAgentProfile,
  DEFAULT_PG_ADVISORY_LOCK_RETRY_MAX_MS,
  DEFAULT_PG_ADVISORY_LOCK_RETRY_MIN_MS,
  DEFAULT_PG_ADVISORY_LOCK_WAIT_MS,
  derivePgAdvisoryLockKeys,
  validateAndCheckMemoryBudget,
} from './store-helpers.ts';
import {
  MAX_PERSONAL_AGENT_ACTIVITIES,
  MAX_PERSONAL_AGENT_AUDIT_LOGS,
  MAX_PERSONAL_AGENT_COMPACTIONS,
  MAX_PERSONAL_AGENT_SCHEDULES,
  type PersonalAgentBriefPreferences,
  type PersonalAgentExtendedAuditAction,
  type PersonalAgentOwner,
  type PersonalAgentProfileInternalPatch,
  type PersonalAgentRuntimeAuditEvent,
  type PersonalAgentStorePort,
} from './types.ts';

function iso(date: Date | string | null | undefined): string | null {
  if (!date) return null;
  return date instanceof Date ? date.toISOString() : new Date(date).toISOString();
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

export type PgAdvisoryLockOptions = {
  /** Maximum time to wait for lock acquisition before throwing `PROCESS_LOCK_TIMEOUT`. */
  waitMs?: number;
  /** Minimum jittered backoff delay between `pg_try_advisory_lock` retries. */
  retryMinMs?: number;
  /** Maximum jittered backoff delay between `pg_try_advisory_lock` retries. */
  retryMaxMs?: number;
  /** Maximum concurrent held advisory-lock connections on this pool (defaults to `max(1, pool.max - 1)`). */
  maxHeldLocks?: number;
};

export type CreatePgPersonalAgentStoreOptions = {
  lockOptions?: PgAdvisoryLockOptions;
};

type PermitWaiter = {
  resolve: (granted: boolean) => void;
  cleanup: () => void;
};

type PoolLockState = {
  maxHeld: number;
  activeHeld: number;
  permitWaiters: PermitWaiter[];
  keyQueues: Map<string, Promise<unknown>>;
};

const poolLockStates = new WeakMap<pg.Pool, PoolLockState>();

function resolvePoolMaxHeld(pool: pg.Pool, override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 1) {
    return Math.floor(override);
  }
  const rawMax = (pool as { options?: { max?: number } }).options?.max;
  const poolMax = typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 1
    ? Math.floor(rawMax)
    : 10;
  // Reserve at least one pooled connection for queries executed while a lock is held
  // (plus non-blocking probes and unrelated API routes) whenever poolMax >= 2.
  return Math.max(1, poolMax - 1);
}

function getPoolLockState(pool: pg.Pool, maxHeldOverride?: number): PoolLockState {
  let state = poolLockStates.get(pool);
  if (!state) {
    state = {
      maxHeld: resolvePoolMaxHeld(pool, maxHeldOverride),
      activeHeld: 0,
      permitWaiters: [],
      keyQueues: new Map(),
    };
    poolLockStates.set(pool, state);
  } else if (typeof maxHeldOverride === 'number' && Number.isFinite(maxHeldOverride) && maxHeldOverride >= 1) {
    state.maxHeld = Math.floor(maxHeldOverride);
  }
  return state;
}

function createLockTimeoutError(namespace: string, resourceKey: string): Error & { code: string } {
  return Object.assign(
    new Error(`Timed out waiting for PostgreSQL advisory lock (${namespace}:${resourceKey}).`),
    { code: 'PROCESS_LOCK_TIMEOUT' },
  );
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return Object.assign(new Error('Advisory lock acquisition aborted.'), { name: 'AbortError' });
}

function tryAcquirePermit(state: PoolLockState): boolean {
  if (state.activeHeld < state.maxHeld && state.permitWaiters.length === 0) {
    state.activeHeld += 1;
    return true;
  }
  return false;
}

function releasePermit(state: PoolLockState): void {
  const next = state.permitWaiters.shift();
  if (next) {
    next.cleanup();
    // Transfer slot directly to the next FIFO waiter without decrementing activeHeld.
    next.resolve(true);
    return;
  }
  state.activeHeld = Math.max(0, state.activeHeld - 1);
}

function acquirePermit(
  state: PoolLockState,
  namespace: string,
  resourceKey: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  if (tryAcquirePermit(state)) {
    return Promise.resolve();
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return Promise.reject(createLockTimeoutError(namespace, resourceKey));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const removeWaiter = () => {
      const idx = state.permitWaiters.indexOf(waiter);
      if (idx >= 0) state.permitWaiters.splice(idx, 1);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      removeWaiter();
      cleanup();
      reject(createAbortError(signal!));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      removeWaiter();
      cleanup();
      reject(createLockTimeoutError(namespace, resourceKey));
    }, remainingMs);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const waiter: PermitWaiter = {
      resolve(granted: boolean) {
        if (settled) {
          if (granted) releasePermit(state);
          return;
        }
        settled = true;
        cleanup();
        resolve();
      },
      cleanup,
    };
    state.permitWaiters.push(waiter);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function sleepBackoff(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  if (delayMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForTurnOrCancel(
  prev: Promise<unknown>,
  namespace: string,
  resourceKey: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError(signal));
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return Promise.reject(createLockTimeoutError(namespace, resourceKey));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(createAbortError(signal!));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(createLockTimeoutError(namespace, resourceKey));
    }, remainingMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    prev.then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
    );
  });
}

async function releaseAdvisoryLockClient(
  client: pg.PoolClient,
  key1: number,
  key2: number,
  acquired: boolean,
): Promise<void> {
  let destroy: boolean | Error = false;
  if (acquired) {
    try {
      const unlockRes = await client.query<{ unlocked: boolean }>(
        'SELECT pg_advisory_unlock($1::int4, $2::int4) AS unlocked',
        [key1, key2],
      );
      if (unlockRes.rows[0]?.unlocked !== true) {
        destroy = true;
      }
    } catch (unlockError) {
      // Closing the connection ends its session so PostgreSQL releases the advisory lock.
      destroy = unlockError instanceof Error ? unlockError : true;
    }
  }
  client.release(destroy);
}

export function createPgPersonalAgentStore(
  db: Database,
  options?: CreatePgPersonalAgentStoreOptions,
): PersonalAgentStorePort {
  const lockOpts = options?.lockOptions;
  const defaultWaitMs = lockOpts?.waitMs ?? DEFAULT_PG_ADVISORY_LOCK_WAIT_MS;
  const defaultRetryMinMs = lockOpts?.retryMinMs ?? DEFAULT_PG_ADVISORY_LOCK_RETRY_MIN_MS;
  const defaultRetryMaxMs = lockOpts?.retryMaxMs ?? DEFAULT_PG_ADVISORY_LOCK_RETRY_MAX_MS;
  const lockState = getPoolLockState(db.$client, lockOpts?.maxHeldLocks);

  const ownerWhere = (table: { workspaceId: any; ownerId: any }, owner: PersonalAgentOwner) =>
    and(eq(table.workspaceId, owner.workspaceId), eq(table.ownerId, owner.ownerId));

  async function withPgAdvisoryLock<T>(
    namespace: string,
    resourceKey: string,
    fn: () => Promise<T>,
    callOpts?: { waitMs?: number; retryMinMs?: number; retryMaxMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    const [key1, key2] = derivePgAdvisoryLockKeys(namespace, resourceKey);
    const waitMs = callOpts?.waitMs ?? defaultWaitMs;
    const retryMinMs = callOpts?.retryMinMs ?? defaultRetryMinMs;
    const retryMaxMs = callOpts?.retryMaxMs ?? defaultRetryMaxMs;
    const signal = callOpts?.signal;
    const deadline = Date.now() + waitMs;
    const queueKey = `${key1}:${key2}`;

    const prev = lockState.keyQueues.get(queueKey) ?? Promise.resolve();
    let releaseQueueSlot!: () => void;
    const slotDone = new Promise<void>((resolve) => {
      releaseQueueSlot = resolve;
    });
    const tail = prev.then(() => slotDone, () => slotDone);
    lockState.keyQueues.set(queueKey, tail);

    try {
      // Enforce strict FIFO order per lock key inside this pool before touching any PG client.
      await waitForTurnOrCancel(prev, namespace, resourceKey, deadline, signal);

      let attempt = 0;
      for (;;) {
        if (signal?.aborted) {
          throw createAbortError(signal);
        }
        await acquirePermit(lockState, namespace, resourceKey, deadline, signal);

        let client: pg.PoolClient;
        try {
          client = await db.$client.connect();
        } catch (error) {
          releasePermit(lockState);
          throw error;
        }

        let acquired = false;
        let queryError: unknown;
        try {
          try {
            const lockRes = await client.query<{ acquired: boolean }>(
              'SELECT pg_try_advisory_lock($1::int4, $2::int4) AS acquired',
              [key1, key2],
            );
            acquired = lockRes.rows[0]?.acquired === true;
          } catch (error) {
            queryError = error;
            throw error;
          }

          if (acquired) {
            return await fn();
          }
        } finally {
          if (queryError !== undefined) {
            client.release(queryError instanceof Error ? queryError : true);
          } else {
            await releaseAdvisoryLockClient(client, key1, key2, acquired);
          }
          releasePermit(lockState);
        }

        // Immediately released client & permit above; wait with bounded jitter before retrying.
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          throw createLockTimeoutError(namespace, resourceKey);
        }
        const delayMs = Math.min(
          remainingMs,
          computePgLockRetryDelayMs(attempt, retryMinMs, retryMaxMs),
        );
        attempt += 1;
        await sleepBackoff(delayMs, signal);
      }
    } finally {
      releaseQueueSlot();
      if (lockState.keyQueues.get(queueKey) === tail) {
        lockState.keyQueues.delete(queueKey);
      }
    }
  }

  async function tryWithPgAdvisoryLock<T>(
    namespace: string,
    resourceKey: string,
    fn: (client: pg.PoolClient) => Promise<T>,
    callOpts?: { reservePoolSlot?: boolean },
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const reservePoolSlot = callOpts?.reservePoolSlot ?? false;
    if (reservePoolSlot && !tryAcquirePermit(lockState)) {
      return { acquired: false };
    }
    const [key1, key2] = derivePgAdvisoryLockKeys(namespace, resourceKey);
    let client: pg.PoolClient;
    try {
      client = await db.$client.connect();
    } catch (error) {
      if (reservePoolSlot) releasePermit(lockState);
      throw error;
    }
    let acquired = false;
    let queryError: unknown;
    try {
      try {
        const lockRes = await client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_lock($1::int4, $2::int4) AS acquired',
          [key1, key2],
        );
        acquired = lockRes.rows[0]?.acquired === true;
      } catch (error) {
        queryError = error;
        throw error;
      }
      if (!acquired) {
        return { acquired: false };
      }
      const value = await fn(client);
      return { acquired: true, value };
    } finally {
      if (queryError !== undefined) {
        client.release(queryError instanceof Error ? queryError : true);
      } else {
        await releaseAdvisoryLockClient(client, key1, key2, acquired);
      }
      if (reservePoolSlot) releasePermit(lockState);
    }
  }

  function withOwnerLock<T>(owner: PersonalAgentOwner, fn: () => Promise<T>): Promise<T> {
    return withPgAdvisoryLock('pa:owner-turn', `${owner.workspaceId}::${owner.ownerId}`, fn);
  }

  async function tryWithCompactionLock(
    owner: PersonalAgentOwner,
    fn: () => Promise<void>,
  ): Promise<boolean> {
    const res = await tryWithPgAdvisoryLock(
      'pa:auto-compact',
      `${owner.workspaceId}::${owner.ownerId}`,
      () => fn(),
      { reservePoolSlot: true },
    );
    return res.acquired;
  }

  async function ensureProfileRow(owner: PersonalAgentOwner): Promise<typeof personalAgentProfiles.$inferSelect> {
    const [existing] = await db
      .select()
      .from(personalAgentProfiles)
      .where(ownerWhere(personalAgentProfiles, owner))
      .limit(1);
    if (existing) return existing;
    const def = createDefaultPersonalAgentProfile();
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

  async function getProfile(owner: PersonalAgentOwner): Promise<PersonalAgentProfile> {
    const [row] = await db
      .select()
      .from(personalAgentProfiles)
      .where(ownerWhere(personalAgentProfiles, owner))
      .limit(1);
    return row ? toProfile(row) : createDefaultPersonalAgentProfile();
  }

  async function updateProfile(
    owner: PersonalAgentOwner,
    patch: PersonalAgentProfileInternalPatch,
  ): Promise<PersonalAgentProfile> {
    const current = toProfile(await ensureProfileRow(owner));
    const normalized = buildNormalizedProfilePatch(current, patch);
    const { lastCompactedAt, ...restNormalized } = normalized;

    const [updated] = await db
      .update(personalAgentProfiles)
      .set(asUpdate(personalAgentProfiles, {
        ...restNormalized,
        ...(lastCompactedAt !== undefined
          ? { lastCompactedAt: lastCompactedAt ? new Date(lastCompactedAt) : null }
          : {}),
        updatedAt: new Date(),
      }))
      .where(ownerWhere(personalAgentProfiles, owner))
      .returning();
    return toProfile(updated!);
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
    const items = await listMemories(owner);
    const { key, keyLower, content, existing } = validateAndCheckMemoryBudget(items, input);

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
    assertScheduleCapacity((await listSchedules(owner)).length);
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
    const nextPrefs = applyBriefFeedbackToPrefs(await getBriefPreferences(owner), briefId, feedback);
    await db
      .update(personalAgentProfiles)
      .set(asUpdate(personalAgentProfiles, {
        briefPrefsJson: nextPrefs,
        updatedAt: new Date(),
      }))
      .where(ownerWhere(personalAgentProfiles, owner));
    return nextPrefs;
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

  const messageOps = createPgPersonalAgentMessageOps({
    db,
    getProfile,
    updateProfile,
    tryWithPgAdvisoryLock,
  });

  return {
    getProfile,
    updateProfile,
    withOwnerLock,
    tryWithCompactionLock,
    ...messageOps,
    appendAuditLog,
    listAuditLogs,
    listCompactions,
    appendCompaction,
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
