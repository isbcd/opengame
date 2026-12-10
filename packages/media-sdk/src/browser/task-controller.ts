/**
 * Framework-agnostic frontend task lifecycle controller (`createMediaTaskController`).
 *
 * Solves frontend lifecycle pain points across web products:
 *   - Built-in anti-double-click guard & locked `idempotencyKey` per logical submission
 *   - Concurrent multi-task tracking (`tasks[]`) so submitting a new task never kills earlier in-flight polls
 *   - Automatic reference file upload orchestration with progress & uploaded-asset cache
 *   - Resilient polling with transient error tolerance, timeout cap, local unmount pause, and optional remote cancel (`DELETE`)
 *   - Multi-task page-refresh persistence (`sessionStorage` or injected storage) to resume all in-flight tasks without duplicate billing
 *   - Explicit `recoverDelivery()` (`POST /recover`) for `delivery_failed` tasks without re-running paid generation
 *   - Unified actionable `uiAction` (`sign_in`, `topup`, `upgrade`, `concurrency_limit`, `edit_input`, `wait_and_retry`, `retry`, `recover_delivery`)
 *
 * Zero `node:*` imports, zero React dependency, `useSyncExternalStore`-compatible.
 */

import {
  toMediaFrontendError,
  type MediaFrontendCancelResponse,
  type MediaFrontendError,
  type MediaFrontendOutputItem,
  type MediaFrontendReferenceInput,
  type MediaFrontendSubmitRequest,
  type MediaFrontendTaskSnapshot,
  type MediaUiAction,
} from '../protocol/index.ts';
import type { MediaModality } from '../types.ts';
import { isMediaFrontendClientError, type MediaFrontendClient } from './client.ts';
import type { MediaFormReference } from './form-controller.ts';

export type MediaTaskPhase =
  | 'idle'
  | 'uploading'
  | 'submitting'
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export type MediaTaskUploadProgress = {
  readonly completed: number;
  readonly total: number;
  readonly currentFileName?: string;
};

export type PersistedMediaTask = {
  readonly taskId: string;
  readonly modality: MediaModality;
  readonly model: string;
  readonly idempotencyKey?: string;
  readonly createdAt: number;
};

export interface MediaTaskStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type MediaTaskEntry = {
  readonly localId: string;
  readonly taskId: string | null;
  readonly modality: MediaModality;
  readonly model: string;
  readonly phase: MediaTaskPhase;
  readonly uploadProgress: MediaTaskUploadProgress | null;
  readonly task: MediaFrontendTaskSnapshot | null;
  readonly outputs: readonly MediaFrontendOutputItem[];
  readonly error: MediaFrontendError | null;
  readonly uiAction: MediaUiAction;
  readonly createdAt: number;
  readonly elapsedMs: number;
};

export type MediaTaskCancelOptions = {
  /** When `true`, also calls `DELETE /tasks/:modality/:taskId` on the BFF and removes persisted recovery state. Default `false` (local poll abort only, safe for component unmount). */
  readonly remote?: boolean;
  /** Optional specific `taskId` or `localId` to cancel; when omitted cancels all active tasks (or active submission). */
  readonly taskId?: string;
};

export type MediaTaskState = {
  /** Phase of the most recent active/primary task. */
  readonly phase: MediaTaskPhase;
  /** True while an upload or submit request is in flight. */
  readonly isBusy: boolean;
  /** True while any tracked task is `queued` or `running`. */
  readonly isPolling: boolean;
  readonly uploadProgress: MediaTaskUploadProgress | null;
  /** Snapshot of the most recent primary task. */
  readonly task: MediaFrontendTaskSnapshot | null;
  /** Outputs of the most recent primary task. */
  readonly outputs: readonly MediaFrontendOutputItem[];
  /** Error of the most recent primary task. */
  readonly error: MediaFrontendError | null;
  readonly uiAction: MediaUiAction;
  readonly elapsedMs: number;
  /** All tracked tasks (newest last), supporting concurrent multi-task generation. */
  readonly tasks: readonly MediaTaskEntry[];
  /** Number of tasks currently uploading, submitting, queued, or running. */
  readonly activeTaskCount: number;
};

export type MediaTaskSubmitInput = {
  readonly request: MediaFrontendSubmitRequest;
  /** Optional local browser files to upload before submitting (merged with `request.references`). */
  readonly references?: readonly MediaFormReference[];
  /** Optional local mask file to upload before submitting an image edit. */
  readonly maskFile?: Blob | File | Uint8Array;
};

export type MediaTaskControllerOptions = {
  readonly client: MediaFrontendClient;
  /** Poll interval in milliseconds (default `1500`). */
  readonly pollIntervalMs?: number;
  /** Overall poll timeout budget in milliseconds (default `15 minutes`). */
  readonly timeoutMs?: number;
  /** Max consecutive transient poll failures before surfacing error (default `4`). */
  readonly maxConsecutivePollErrors?: number;
  /** Max tracked task entries retained in memory (default `50`). */
  readonly maxTrackedTasks?: number;
  /** Storage for page-refresh task recovery (defaults to `globalThis.sessionStorage` when available, or `false` to disable). */
  readonly storage?: MediaTaskStorage | false;
  /** Storage key used to persist active in-flight task metadata. */
  readonly storageKey?: string;
  /** Optional callback fired when a task reaches terminal `succeeded`. */
  readonly onSucceeded?: (snapshot: MediaFrontendTaskSnapshot) => void;
  /** Optional callback fired when a task fails or hits a delivery/API error. */
  readonly onError?: (error: MediaFrontendError) => void;
};

export interface MediaTaskController {
  getState(): MediaTaskState;
  subscribe(listener: () => void): () => void;
  submit(input: MediaTaskSubmitInput): Promise<MediaFrontendTaskSnapshot | null>;
  resume(task: Pick<PersistedMediaTask, 'modality' | 'taskId'> & { readonly model?: string }): Promise<MediaFrontendTaskSnapshot | null>;
  restore(): Promise<MediaFrontendTaskSnapshot | null>;
  cancel(options?: MediaTaskCancelOptions): Promise<readonly MediaFrontendCancelResponse[]> | void;
  cancelTask(idOrTaskId: string, options?: { readonly remote?: boolean }): Promise<MediaFrontendCancelResponse | null>;
  recoverDelivery(idOrTaskId?: string): Promise<MediaFrontendTaskSnapshot | null>;
  dismissTask(idOrTaskId: string): void;
  reset(): void;
}

function defaultStorage(): MediaTaskStorage | undefined {
  try {
    if (typeof globalThis !== 'undefined' && 'sessionStorage' in globalThis && globalThis.sessionStorage) {
      return globalThis.sessionStorage;
    }
  } catch {
    // Restricted browser privacy context
  }
  return undefined;
}

let localEntrySeq = 0;
function nextLocalEntryId(): string {
  localEntrySeq += 1;
  return `mt_${Date.now().toString(36)}_${localEntrySeq}`;
}

function generateIdempotencyKey(modality: MediaModality): string {
  const prefix = modality === '3d' ? 's3d' : modality.slice(0, 3);
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, '')}`;
  }
  const rand = Math.random().toString(36).slice(2, 12);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function extractFrontendError(err: unknown): MediaFrontendError {
  if (isMediaFrontendClientError(err)) return err.frontendError;
  return toMediaFrontendError(err);
}

function isInFlightPhase(phase: MediaTaskPhase): boolean {
  return phase === 'uploading' || phase === 'submitting' || phase === 'queued' || phase === 'running';
}

const INITIAL_STATE: MediaTaskState = {
  phase: 'idle',
  isBusy: false,
  isPolling: false,
  uploadProgress: null,
  task: null,
  outputs: [],
  error: null,
  uiAction: 'none',
  elapsedMs: 0,
  tasks: [],
  activeTaskCount: 0,
};

export function createMediaTaskController(options: MediaTaskControllerOptions): MediaTaskController {
  const { client } = options;
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1500);
  const timeoutMs = Math.max(1000, options.timeoutMs ?? 15 * 60_000);
  const maxConsecutivePollErrors = Math.max(1, options.maxConsecutivePollErrors ?? 4);
  const maxTrackedTasks = Math.max(1, options.maxTrackedTasks ?? 50);
  const storage = options.storage === false ? undefined : (options.storage ?? defaultStorage());
  const storageKey = options.storageKey ?? 'opendesign.media_sdk.active_task';

  const listeners = new Set<() => void>();
  const uploadedFileCache = new WeakMap<object, string>();
  const entryAborts = new Map<string, AbortController>();

  let entries: MediaTaskEntry[] = [];
  let primaryLocalId: string | null = null;
  let submittingRunPromise: Promise<MediaFrontendTaskSnapshot | null> | null = null;
  let submittingLocalId: string | null = null;
  let state: MediaTaskState = INITIAL_STATE;

  const persistMap = new Map<string, PersistedMediaTask>();

  const flushPersistedTasks = () => {
    if (!storage) return;
    try {
      if (persistMap.size === 0) {
        storage.removeItem(storageKey);
      } else {
        const list = [...persistMap.values()];
        storage.setItem(storageKey, JSON.stringify(list));
      }
    } catch {
      // Ignore storage quota or privacy restrictions
    }
  };

  const upsertPersistedTask = (record: PersistedMediaTask) => {
    persistMap.set(`${record.modality}:${record.taskId}`, record);
    flushPersistedTasks();
  };

  const removePersistedTask = (modality: MediaModality, taskId: string) => {
    if (persistMap.delete(`${modality}:${taskId}`)) {
      flushPersistedTasks();
    }
  };

  const clearAllPersistedTasks = () => {
    persistMap.clear();
    flushPersistedTasks();
  };

  const readPersistedTasks = (): PersistedMediaTask[] => {
    if (!storage) return [];
    try {
      const raw = storage.getItem(storageKey);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const out: PersistedMediaTask[] = [];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Partial<PersistedMediaTask>;
        if (typeof rec.taskId === 'string' && rec.taskId && typeof rec.modality === 'string') {
          out.push({
            taskId: rec.taskId,
            modality: rec.modality as MediaModality,
            model: typeof rec.model === 'string' ? rec.model : '',
            ...(typeof rec.idempotencyKey === 'string' ? { idempotencyKey: rec.idempotencyKey } : {}),
            createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : Date.now(),
          });
        }
      }
      return out;
    } catch {
      return [];
    }
  };

  const computeAndEmit = () => {
    const primary =
      (primaryLocalId ? entries.find(e => e.localId === primaryLocalId) : undefined) ??
      entries[entries.length - 1] ??
      null;
    const isBusy = entries.some(e => e.phase === 'uploading' || e.phase === 'submitting');
    const isPolling = entries.some(e => e.phase === 'queued' || e.phase === 'running');
    const activeTaskCount = entries.filter(e => isInFlightPhase(e.phase)).length;

    state = primary
      ? {
          phase: primary.phase,
          isBusy,
          isPolling,
          uploadProgress: primary.uploadProgress,
          task: primary.task,
          outputs: primary.outputs,
          error: primary.error,
          uiAction: primary.uiAction,
          elapsedMs: primary.elapsedMs,
          tasks: entries,
          activeTaskCount,
        }
      : {
          ...INITIAL_STATE,
          tasks: entries,
          activeTaskCount,
        };

    for (const listener of listeners) {
      listener();
    }
  };

  const trimEntries = () => {
    if (entries.length <= maxTrackedTasks) return;
    // Prefer trimming oldest terminal entries first so active tasks are never dropped
    const next: MediaTaskEntry[] = [...entries];
    while (next.length > maxTrackedTasks) {
      const terminalIdx = next.findIndex(e => !isInFlightPhase(e.phase) && e.localId !== primaryLocalId);
      if (terminalIdx >= 0) {
        next.splice(terminalIdx, 1);
      } else {
        break;
      }
    }
    entries = next;
  };

  const addEntry = (entry: MediaTaskEntry) => {
    entries = [...entries, entry];
    primaryLocalId = entry.localId;
    trimEntries();
    computeAndEmit();
  };

  const updateEntry = (localId: string, patch: Partial<MediaTaskEntry>) => {
    let changed = false;
    entries = entries.map(e => {
      if (e.localId !== localId) return e;
      changed = true;
      const merged: MediaTaskEntry = { ...e, ...patch };
      return {
        ...merged,
        outputs: merged.task?.outputs ?? merged.outputs,
        uiAction: merged.error?.uiAction ?? 'none',
      };
    });
    if (changed) {
      computeAndEmit();
    }
  };

  const findEntry = (idOrTaskId: string): MediaTaskEntry | undefined =>
    entries.find(e => e.localId === idOrTaskId || e.taskId === idOrTaskId);

  const resolveSnapshotUrls = (snapshot: MediaFrontendTaskSnapshot): MediaFrontendTaskSnapshot => ({
    ...snapshot,
    outputs: snapshot.outputs.map(o => ({
      ...o,
      contentUrl: client.resolveContentUrl(o.contentUrl),
      ...(o.lastFrameUrl ? { lastFrameUrl: client.resolveContentUrl(o.lastFrameUrl) } : {}),
    })),
  });

  const pollUntilDone = async (
    localId: string,
    modality: MediaModality,
    taskId: string,
    startedAt: number,
    abort: AbortController,
  ): Promise<MediaFrontendTaskSnapshot | null> => {
    const deadline = Date.now() + timeoutMs;
    let consecutiveErrors = 0;

    while (!abort.signal.aborted) {
      if (Date.now() > deadline) {
        const timeoutErr: MediaFrontendError = {
          code: 'poll_timeout',
          category: 'infra_error',
          uiAction: 'retry',
          message: `Timed out waiting for ${modality} task ${taskId}`,
          retryable: true,
          taskId,
        };
        updateEntry(localId, { phase: 'failed', error: timeoutErr, elapsedMs: Date.now() - startedAt });
        options.onError?.(timeoutErr);
        return null;
      }

      try {
        const snapshot = await client.getTask(modality, taskId, { signal: abort.signal });
        consecutiveErrors = 0;

        const resolvedSnapshot = resolveSnapshotUrls(snapshot);

        if (resolvedSnapshot.status === 'succeeded') {
          // If host delivery failed, preserve taskId + persisted record so UI can trigger recoverDelivery()
          if (resolvedSnapshot.error?.category === 'delivery_failed') {
            updateEntry(localId, {
              phase: 'failed',
              task: resolvedSnapshot,
              outputs: resolvedSnapshot.outputs,
              error: resolvedSnapshot.error,
              elapsedMs: Date.now() - startedAt,
            });
            options.onError?.(resolvedSnapshot.error);
            return resolvedSnapshot;
          }
          removePersistedTask(modality, taskId);
          updateEntry(localId, {
            phase: 'succeeded',
            task: resolvedSnapshot,
            outputs: resolvedSnapshot.outputs,
            error: null,
            elapsedMs: Date.now() - startedAt,
          });
          options.onSucceeded?.(resolvedSnapshot);
          return resolvedSnapshot;
        }

        if (resolvedSnapshot.status === 'cancelled') {
          removePersistedTask(modality, taskId);
          updateEntry(localId, {
            phase: 'cancelled',
            task: resolvedSnapshot,
            outputs: resolvedSnapshot.outputs,
            error: null,
            elapsedMs: Date.now() - startedAt,
          });
          return resolvedSnapshot;
        }

        if (resolvedSnapshot.status === 'failed') {
          removePersistedTask(modality, taskId);
          const failErr: MediaFrontendError = resolvedSnapshot.error ?? {
            code: 'task_failed',
            category: 'infra_error',
            uiAction: 'retry',
            message: 'Media generation task failed',
            retryable: false,
            taskId,
          };
          updateEntry(localId, {
            phase: 'failed',
            task: resolvedSnapshot,
            outputs: resolvedSnapshot.outputs,
            error: failErr,
            elapsedMs: Date.now() - startedAt,
          });
          options.onError?.(failErr);
          return resolvedSnapshot;
        }

        updateEntry(localId, {
          phase: resolvedSnapshot.status === 'queued' ? 'queued' : 'running',
          task: resolvedSnapshot,
          outputs: resolvedSnapshot.outputs,
          error: null,
          elapsedMs: Date.now() - startedAt,
        });
      } catch (err) {
        if (abort.signal.aborted) return null;
        const fe = extractFrontendError(err);
        consecutiveErrors += 1;
        if (!fe.retryable || consecutiveErrors >= maxConsecutivePollErrors) {
          if (!fe.retryable) removePersistedTask(modality, taskId);
          updateEntry(localId, { phase: 'failed', error: fe, elapsedMs: Date.now() - startedAt });
          options.onError?.(fe);
          return null;
        }
      }

      try {
        await abortableSleep(pollIntervalMs, abort.signal);
      } catch {
        return null;
      }
    }

    return null;
  };

  const uploadPendingReferences = async (
    localId: string,
    refs: readonly MediaFormReference[] | undefined,
    existing: readonly MediaFrontendReferenceInput[] | undefined,
    abort: AbortController,
  ): Promise<MediaFrontendReferenceInput[]> => {
    if (!refs || refs.length === 0) return [...(existing ?? [])];
    const pendingFiles = refs.filter(r => !r.assetId && r.file);
    let completed = 0;
    const resolved: MediaFrontendReferenceInput[] = [];

    if (pendingFiles.length > 0) {
      updateEntry(localId, {
        phase: 'uploading',
        uploadProgress: { completed: 0, total: pendingFiles.length, currentFileName: pendingFiles[0]?.name },
        error: null,
      });
    }

    for (const ref of refs) {
      if (ref.assetId) {
        resolved.push({
          assetId: ref.assetId,
          kind: ref.kind,
          ...(ref.role ? { role: ref.role } : {}),
        });
        continue;
      }
      if (!ref.file) continue;
      const cacheKey = typeof ref.file === 'object' ? ref.file : null;
      const cachedId = cacheKey ? uploadedFileCache.get(cacheKey) : undefined;
      let assetId = cachedId;
      if (!assetId) {
        updateEntry(localId, {
          phase: 'uploading',
          uploadProgress: { completed, total: pendingFiles.length, currentFileName: ref.name },
        });
        const uploaded = await client.uploadFile(ref.file, {
          filename: ref.name,
          mimeType: ref.mimeType,
          signal: abort.signal,
        });
        assetId = uploaded.assetId;
        if (cacheKey) uploadedFileCache.set(cacheKey, assetId);
      }
      completed += 1;
      updateEntry(localId, {
        phase: 'uploading',
        uploadProgress: { completed, total: pendingFiles.length, currentFileName: ref.name },
      });
      resolved.push({
        assetId,
        kind: ref.kind,
        ...(ref.role ? { role: ref.role } : {}),
      });
    }

    return resolved;
  };

  const resumeSingle = (
    target: Pick<PersistedMediaTask, 'modality' | 'taskId'> & { readonly model?: string; readonly createdAt?: number },
  ): Promise<MediaFrontendTaskSnapshot | null> => {
    const existing = entries.find(e => e.taskId === target.taskId && e.modality === target.modality);
    const localId = existing?.localId ?? nextLocalEntryId();
    const startedAt = target.createdAt ?? existing?.createdAt ?? Date.now();

    // Stop any previous poll loop for this exact task only (never other concurrent tasks)
    entryAborts.get(localId)?.abort();
    const abort = new AbortController();
    entryAborts.set(localId, abort);

    upsertPersistedTask({
      taskId: target.taskId,
      modality: target.modality,
      model: target.model ?? existing?.model ?? '',
      createdAt: startedAt,
    });

    const initialSnapshot: MediaFrontendTaskSnapshot =
      existing?.task ?? {
        taskId: target.taskId,
        modality: target.modality,
        model: target.model ?? '',
        status: 'running',
        outputs: [],
      };

    if (existing) {
      primaryLocalId = localId;
      updateEntry(localId, {
        phase: 'running',
        task: initialSnapshot,
        error: null,
      });
    } else {
      addEntry({
        localId,
        taskId: target.taskId,
        modality: target.modality,
        model: target.model ?? '',
        phase: 'running',
        uploadProgress: null,
        task: initialSnapshot,
        outputs: [],
        error: null,
        uiAction: 'none',
        createdAt: startedAt,
        elapsedMs: 0,
      });
    }

    return (async () => {
      try {
        return await pollUntilDone(localId, target.modality, target.taskId, startedAt, abort);
      } finally {
        if (entryAborts.get(localId) === abort) {
          entryAborts.delete(localId);
        }
      }
    })();
  };

  const cancelEntryInternal = async (
    entry: MediaTaskEntry,
    remote: boolean,
  ): Promise<MediaFrontendCancelResponse | null> => {
    const abort = entryAborts.get(entry.localId);
    if (abort) {
      entryAborts.delete(entry.localId);
      abort.abort();
    }
    if (submittingLocalId === entry.localId) {
      submittingLocalId = null;
      submittingRunPromise = null;
    }

    if (isInFlightPhase(entry.phase)) {
      updateEntry(entry.localId, { phase: 'cancelled', uploadProgress: null });
    }

    if (remote && entry.taskId) {
      removePersistedTask(entry.modality, entry.taskId);
      return await client.cancelTask(entry.modality, entry.taskId);
    }

    return null;
  };

  return {
    getState: () => state,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    submit(input) {
      // Built-in anti-double-click deduplication while an upload/submit HTTP request is still in flight.
      // Once submitted (queued/running), subsequent submit() calls run CONCURRENTLY without aborting earlier tasks!
      if (submittingRunPromise && submittingLocalId) {
        const subEntry = findEntry(submittingLocalId);
        if (subEntry && (subEntry.phase === 'uploading' || subEntry.phase === 'submitting')) {
          return submittingRunPromise;
        }
      }

      const localId = nextLocalEntryId();
      const abort = new AbortController();
      entryAborts.set(localId, abort);
      const startedAt = Date.now();

      addEntry({
        localId,
        taskId: null,
        modality: input.request.modality,
        model: input.request.model,
        phase: 'submitting',
        uploadProgress: null,
        task: null,
        outputs: [],
        error: null,
        uiAction: 'none',
        createdAt: startedAt,
        elapsedMs: 0,
      });

      const run = (async (): Promise<MediaFrontendTaskSnapshot | null> => {
        try {
          const idempotencyKey =
            input.request.idempotencyKey ?? generateIdempotencyKey(input.request.modality);
          const resolvedRefs = await uploadPendingReferences(
            localId,
            input.references,
            input.request.references,
            abort,
          );

          let maskAssetId = input.request.maskAssetId;
          if (!maskAssetId && input.maskFile) {
            const cachedMask = uploadedFileCache.get(input.maskFile);
            if (cachedMask) {
              maskAssetId = cachedMask;
            } else {
              const uploadedMask = await client.uploadFile(input.maskFile, { signal: abort.signal });
              maskAssetId = uploadedMask.assetId;
              uploadedFileCache.set(input.maskFile, maskAssetId);
            }
          }

          updateEntry(localId, { phase: 'submitting', uploadProgress: null, error: null });

          const submitted = await client.submitTask(
            {
              ...input.request,
              idempotencyKey,
              ...(resolvedRefs.length > 0 ? { references: resolvedRefs } : {}),
              ...(maskAssetId ? { maskAssetId } : {}),
            },
            { signal: abort.signal },
          );

          // Submission accepted by server — release double-click lock so user can queue concurrent tasks
          if (submittingLocalId === localId) {
            submittingLocalId = null;
            submittingRunPromise = null;
          }

          upsertPersistedTask({
            taskId: submitted.taskId,
            modality: submitted.modality,
            model: submitted.model,
            idempotencyKey: submitted.idempotencyKey ?? idempotencyKey,
            createdAt: startedAt,
          });

          updateEntry(localId, {
            taskId: submitted.taskId,
            phase: submitted.status === 'queued' ? 'queued' : 'running',
            task: submitted,
            outputs: submitted.outputs,
            error: null,
            elapsedMs: Date.now() - startedAt,
          });

          return await pollUntilDone(localId, submitted.modality, submitted.taskId, startedAt, abort);
        } catch (err) {
          if (submittingLocalId === localId) {
            submittingLocalId = null;
            submittingRunPromise = null;
          }
          if (abort.signal.aborted) return null;
          const fe = extractFrontendError(err);
          updateEntry(localId, {
            phase: 'failed',
            uploadProgress: null,
            error: fe,
            elapsedMs: Date.now() - startedAt,
          });
          options.onError?.(fe);
          return null;
        } finally {
          if (submittingLocalId === localId) {
            submittingLocalId = null;
            submittingRunPromise = null;
          }
          if (entryAborts.get(localId) === abort) {
            entryAborts.delete(localId);
          }
        }
      })();

      submittingLocalId = localId;
      submittingRunPromise = run;
      return run;
    },

    resume(target) {
      return resumeSingle(target);
    },

    async restore() {
      const persisted = readPersistedTasks();
      if (persisted.length === 0) return null;
      const results = await Promise.all(persisted.map(item => resumeSingle(item)));
      return results[results.length - 1] ?? null;
    },

    cancel(cancelOpts) {
      const remote = cancelOpts?.remote === true;
      const targetId = cancelOpts?.taskId;
      const targets = targetId
        ? entries.filter(e => e.localId === targetId || e.taskId === targetId)
        : entries.filter(e => isInFlightPhase(e.phase));

      if (!remote) {
        for (const entry of targets) {
          void cancelEntryInternal(entry, false);
        }
        return;
      }

      return Promise.all(targets.map(entry => cancelEntryInternal(entry, true))).then(results =>
        results.filter((r): r is MediaFrontendCancelResponse => r !== null),
      );
    },

    async cancelTask(idOrTaskId, opts = {}) {
      const entry = findEntry(idOrTaskId);
      if (!entry) return null;
      return await cancelEntryInternal(entry, opts.remote === true);
    },

    async recoverDelivery(idOrTaskId) {
      let entry: MediaTaskEntry | undefined;
      if (idOrTaskId) {
        entry = findEntry(idOrTaskId);
      } else {
        const primary = primaryLocalId ? findEntry(primaryLocalId) : undefined;
        if (primary?.error?.category === 'delivery_failed' && primary.taskId) {
          entry = primary;
        } else {
          entry =
            [...entries].reverse().find(e => e.error?.category === 'delivery_failed' && e.taskId) ??
            primary;
        }
      }
      if (!entry || !entry.taskId) return null;

      try {
        const snapshot = await client.recoverDelivery(entry.modality, entry.taskId);
        const resolved = resolveSnapshotUrls(snapshot);
        if (resolved.error?.category === 'delivery_failed') {
          updateEntry(entry.localId, {
            phase: 'failed',
            task: resolved,
            outputs: resolved.outputs,
            error: resolved.error,
          });
          options.onError?.(resolved.error);
          return resolved;
        }
        removePersistedTask(entry.modality, entry.taskId);
        updateEntry(entry.localId, {
          phase: 'succeeded',
          task: resolved,
          outputs: resolved.outputs,
          error: null,
        });
        options.onSucceeded?.(resolved);
        return resolved;
      } catch (err) {
        const fe = extractFrontendError(err);
        updateEntry(entry.localId, { phase: 'failed', error: fe });
        options.onError?.(fe);
        return null;
      }
    },

    dismissTask(idOrTaskId) {
      const entry = findEntry(idOrTaskId);
      if (!entry) return;
      entryAborts.get(entry.localId)?.abort();
      entryAborts.delete(entry.localId);
      if (entry.taskId) {
        removePersistedTask(entry.modality, entry.taskId);
      }
      entries = entries.filter(e => e.localId !== entry.localId);
      if (primaryLocalId === entry.localId) {
        primaryLocalId = entries[entries.length - 1]?.localId ?? null;
      }
      computeAndEmit();
    },

    reset() {
      for (const abort of entryAborts.values()) {
        abort.abort();
      }
      entryAborts.clear();
      submittingLocalId = null;
      submittingRunPromise = null;
      clearAllPersistedTasks();
      entries = [];
      primaryLocalId = null;
      state = INITIAL_STATE;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}
