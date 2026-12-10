/**
 * Framework-agnostic frontend task lifecycle controller (`createMediaTaskController`).
 *
 * Solves frontend lifecycle pain points across web products:
 *   - Built-in anti-double-click guard & locked `idempotencyKey` per logical submission
 *   - Automatic reference file upload orchestration with progress & uploaded-asset cache
 *   - Resilient polling with transient error tolerance, timeout cap, and `AbortSignal` cancel
 *   - Page-refresh persistence (`sessionStorage` or injected storage) to resume in-flight tasks
 *     without duplicate submission or billing
 *   - Unified actionable `uiAction` (`sign_in`, `topup`, `upgrade`, `edit_input`, `wait_and_retry`,
 *     `retry`, `recover_delivery`)
 *
 * Zero `node:*` imports, zero React dependency, `useSyncExternalStore`-compatible.
 */

import {
  toMediaFrontendError,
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

export type MediaTaskState = {
  readonly phase: MediaTaskPhase;
  readonly isBusy: boolean;
  readonly isPolling: boolean;
  readonly uploadProgress: MediaTaskUploadProgress | null;
  readonly task: MediaFrontendTaskSnapshot | null;
  readonly outputs: readonly MediaFrontendOutputItem[];
  readonly error: MediaFrontendError | null;
  readonly uiAction: MediaUiAction;
  readonly elapsedMs: number;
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
  cancel(): void;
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
};

export function createMediaTaskController(options: MediaTaskControllerOptions): MediaTaskController {
  const { client } = options;
  const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1500);
  const timeoutMs = Math.max(1000, options.timeoutMs ?? 15 * 60_000);
  const maxConsecutivePollErrors = Math.max(1, options.maxConsecutivePollErrors ?? 4);
  const storage = options.storage === false ? undefined : (options.storage ?? defaultStorage());
  const storageKey = options.storageKey ?? 'opendesign.media_sdk.active_task';

  const listeners = new Set<() => void>();
  const uploadedFileCache = new WeakMap<object, string>();

  let state: MediaTaskState = INITIAL_STATE;
  let activeAbort: AbortController | null = null;
  let activeRunPromise: Promise<MediaFrontendTaskSnapshot | null> | null = null;
  let startedAt = 0;

  const setState = (patch: Partial<MediaTaskState>) => {
    const next: MediaTaskState = {
      ...state,
      ...patch,
    };
    const nextError = next.error;
    state = {
      ...next,
      isBusy: next.phase === 'uploading' || next.phase === 'submitting',
      isPolling: next.phase === 'queued' || next.phase === 'running',
      outputs: next.task?.outputs ?? [],
      uiAction: nextError?.uiAction ?? 'none',
    };
    for (const listener of listeners) {
      listener();
    }
  };

  const persistTask = (record: PersistedMediaTask | null) => {
    if (!storage) return;
    try {
      if (!record) {
        storage.removeItem(storageKey);
      } else {
        storage.setItem(storageKey, JSON.stringify(record));
      }
    } catch {
      // Ignore storage quota or privacy restrictions
    }
  };

  const readPersistedTask = (): PersistedMediaTask | null => {
    if (!storage) return null;
    try {
      const raw = storage.getItem(storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<PersistedMediaTask>;
      if (typeof parsed.taskId === 'string' && parsed.taskId && typeof parsed.modality === 'string') {
        return {
          taskId: parsed.taskId,
          modality: parsed.modality as MediaModality,
          model: typeof parsed.model === 'string' ? parsed.model : '',
          ...(typeof parsed.idempotencyKey === 'string' ? { idempotencyKey: parsed.idempotencyKey } : {}),
          createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now(),
        };
      }
    } catch {
      // Corrupt entry; ignore
    }
    return null;
  };

  const pollUntilDone = async (
    modality: MediaModality,
    taskId: string,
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
        setState({ phase: 'failed', error: timeoutErr, elapsedMs: Date.now() - startedAt });
        options.onError?.(timeoutErr);
        return null;
      }

      try {
        const snapshot = await client.getTask(modality, taskId, { signal: abort.signal });
        consecutiveErrors = 0;

        // Resolve absolute/relative content URLs for immediate <img src> / <video src> use
        const resolvedSnapshot: MediaFrontendTaskSnapshot = {
          ...snapshot,
          outputs: snapshot.outputs.map(o => ({
            ...o,
            contentUrl: client.resolveContentUrl(o.contentUrl),
            ...(o.lastFrameUrl ? { lastFrameUrl: client.resolveContentUrl(o.lastFrameUrl) } : {}),
          })),
        };

        if (resolvedSnapshot.status === 'succeeded') {
          // If host delivery failed, preserve taskId + persisted record so UI can trigger recovery!
          if (resolvedSnapshot.error?.category === 'delivery_failed') {
            setState({
              phase: 'failed',
              task: resolvedSnapshot,
              error: resolvedSnapshot.error,
              elapsedMs: Date.now() - startedAt,
            });
            options.onError?.(resolvedSnapshot.error);
            return resolvedSnapshot;
          }
          persistTask(null);
          setState({
            phase: 'succeeded',
            task: resolvedSnapshot,
            error: null,
            elapsedMs: Date.now() - startedAt,
          });
          options.onSucceeded?.(resolvedSnapshot);
          return resolvedSnapshot;
        }

        if (resolvedSnapshot.status === 'failed') {
          persistTask(null);
          const failErr: MediaFrontendError = resolvedSnapshot.error ?? {
            code: 'task_failed',
            category: 'infra_error',
            uiAction: 'retry',
            message: 'Media generation task failed',
            retryable: false,
            taskId,
          };
          setState({
            phase: 'failed',
            task: resolvedSnapshot,
            error: failErr,
            elapsedMs: Date.now() - startedAt,
          });
          options.onError?.(failErr);
          return resolvedSnapshot;
        }

        setState({
          phase: resolvedSnapshot.status === 'queued' ? 'queued' : 'running',
          task: resolvedSnapshot,
          error: null,
          elapsedMs: Date.now() - startedAt,
        });
      } catch (err) {
        if (abort.signal.aborted) return null;
        const fe = extractFrontendError(err);
        consecutiveErrors += 1;
        if (!fe.retryable || consecutiveErrors >= maxConsecutivePollErrors) {
          if (!fe.retryable) persistTask(null);
          setState({ phase: 'failed', error: fe, elapsedMs: Date.now() - startedAt });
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
    refs: readonly MediaFormReference[] | undefined,
    existing: readonly MediaFrontendReferenceInput[] | undefined,
    abort: AbortController,
  ): Promise<MediaFrontendReferenceInput[]> => {
    if (!refs || refs.length === 0) return [...(existing ?? [])];
    const pendingFiles = refs.filter(r => !r.assetId && r.file);
    let completed = 0;
    const resolved: MediaFrontendReferenceInput[] = [];

    if (pendingFiles.length > 0) {
      setState({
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
        setState({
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
      setState({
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

  return {
    getState: () => state,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    submit(input) {
      // Built-in anti-double-click deduplication while uploading/submitting
      if (activeRunPromise && (state.phase === 'uploading' || state.phase === 'submitting')) {
        return activeRunPromise;
      }

      activeAbort?.abort();
      const abort = new AbortController();
      activeAbort = abort;
      startedAt = Date.now();

      const run = (async (): Promise<MediaFrontendTaskSnapshot | null> => {
        try {
          const idempotencyKey =
            input.request.idempotencyKey ?? generateIdempotencyKey(input.request.modality);
          const resolvedRefs = await uploadPendingReferences(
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

          setState({ phase: 'submitting', uploadProgress: null, error: null });

          const submitted = await client.submitTask(
            {
              ...input.request,
              idempotencyKey,
              ...(resolvedRefs.length > 0 ? { references: resolvedRefs } : {}),
              ...(maskAssetId ? { maskAssetId } : {}),
            },
            { signal: abort.signal },
          );

          persistTask({
            taskId: submitted.taskId,
            modality: submitted.modality,
            model: submitted.model,
            idempotencyKey: submitted.idempotencyKey ?? idempotencyKey,
            createdAt: Date.now(),
          });

          setState({
            phase: submitted.status === 'queued' ? 'queued' : 'running',
            task: submitted,
            error: null,
            elapsedMs: Date.now() - startedAt,
          });

          return await pollUntilDone(submitted.modality, submitted.taskId, abort);
        } catch (err) {
          if (abort.signal.aborted) return null;
          const fe = extractFrontendError(err);
          setState({
            phase: 'failed',
            uploadProgress: null,
            error: fe,
            elapsedMs: Date.now() - startedAt,
          });
          options.onError?.(fe);
          return null;
        } finally {
          if (activeAbort === abort) {
            activeRunPromise = null;
          }
        }
      })();

      activeRunPromise = run;
      return run;
    },

    resume(target) {
      activeAbort?.abort();
      const abort = new AbortController();
      activeAbort = abort;
      startedAt = Date.now();
      persistTask({
        taskId: target.taskId,
        modality: target.modality,
        model: target.model ?? '',
        createdAt: Date.now(),
      });
      setState({
        phase: 'running',
        task: state.task?.taskId === target.taskId
          ? state.task
          : {
              taskId: target.taskId,
              modality: target.modality,
              model: target.model ?? '',
              status: 'running',
              outputs: [],
            },
        error: null,
      });

      const run = (async () => {
        try {
          return await pollUntilDone(target.modality, target.taskId, abort);
        } finally {
          if (activeAbort === abort) {
            activeRunPromise = null;
          }
        }
      })();
      activeRunPromise = run;
      return run;
    },

    async restore() {
      const persisted = readPersistedTask();
      if (!persisted) return null;
      return this.resume(persisted);
    },

    cancel() {
      activeAbort?.abort();
      activeAbort = null;
      activeRunPromise = null;
      if (state.phase !== 'idle' && state.phase !== 'succeeded' && state.phase !== 'failed') {
        setState({ phase: 'cancelled', uploadProgress: null });
      }
    },

    reset() {
      activeAbort?.abort();
      activeAbort = null;
      activeRunPromise = null;
      persistTask(null);
      state = INITIAL_STATE;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}
