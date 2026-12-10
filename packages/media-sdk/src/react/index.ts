/**
 * `@opendesignai/media-sdk/react` — Idiomatic React 18/19 hooks paired with
 * `@opendesignai/media-sdk/server` and `@opendesignai/media-sdk/browser`.
 *
 * Uses `useSyncExternalStore` for tear-free concurrent rendering and keeps `react` as an optional
 * peer dependency (zero React bundled, zero `node:*` imports).
 *
 * Quickstart (one-liner for Banana / HappyWan / OpenGame / new web apps):
 * ```tsx
 * const gen = useMediaGenerator({ endpoint: '/api/media', modality: 'image' });
 * ```
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  createMediaFormController,
  createMediaFrontendClient,
  createMediaTaskController,
  isMediaFrontendClientError,
  type MediaFormController,
  type MediaFormControllerOptions,
  type MediaFormReference,
  type MediaFormState,
  type MediaFrontendCatalogResponse,
  type MediaFrontendClient,
  type MediaFrontendClientOptions,
  type MediaFrontendError,
  type MediaFrontendTaskSnapshot,
  type MediaTaskController,
  type MediaTaskControllerOptions,
  type MediaTaskState,
  type MediaUiAction,
} from '../browser/index.ts';
import type { NormalizedMediaModel } from '../capabilities/types.ts';
import { toMediaFrontendError } from '../protocol/index.ts';
import type {
  MediaFrontendEstimateRequest,
  MediaFrontendEstimateResponse,
} from '../protocol/index.ts';
import type { MediaModality, MediaSpeechVoice, VideoImageRole } from '../types.ts';

export * from '../browser/index.ts';

function inferReferenceKind(file: File | Blob, fallbackModality: MediaModality): 'image' | 'video' | 'audio' {
  const mime = (file.type || '').toLowerCase();
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('image/')) return 'image';
  if (fallbackModality === 'audio') return 'audio';
  return 'image';
}

export type UseMediaCatalogOptions = MediaFrontendClientOptions & {
  readonly client?: MediaFrontendClient;
  readonly modality?: MediaModality | readonly MediaModality[];
  /** Disable auto-fetching on mount when `false` (default `true`). */
  readonly enabled?: boolean;
};

export type UseMediaCatalogResult = {
  readonly models: readonly NormalizedMediaModel[];
  readonly status: MediaFrontendCatalogResponse['status'] | 'loading';
  readonly stale: boolean;
  readonly loading: boolean;
  readonly error: MediaFrontendError | null;
  readonly uiAction: MediaUiAction;
  readonly refresh: () => Promise<void>;
};

export function useMediaFrontendClient(
  options: (MediaFrontendClientOptions & { readonly client?: MediaFrontendClient }) = {},
): MediaFrontendClient {
  const { client, endpoint, fetcher, credentials, headers } = options;
  return useMemo(
    () =>
      client ??
      createMediaFrontendClient({
        ...(endpoint !== undefined ? { endpoint } : {}),
        ...(fetcher !== undefined ? { fetcher } : {}),
        ...(credentials !== undefined ? { credentials } : {}),
        ...(headers !== undefined ? { headers } : {}),
      }),
    [client, endpoint, fetcher, credentials, headers],
  );
}

export function useMediaCatalog(options: UseMediaCatalogOptions = {}): UseMediaCatalogResult {
  const client = useMediaFrontendClient(options);
  const enabled = options.enabled ?? true;
  const modalityKey: string =
    typeof options.modality === 'string'
      ? options.modality
      : Array.isArray(options.modality)
        ? options.modality.join(',')
        : '';

  const [models, setModels] = useState<readonly NormalizedMediaModel[]>([]);
  const [status, setStatus] = useState<MediaFrontendCatalogResponse['status'] | 'loading'>(
    enabled ? 'loading' : 'ok',
  );
  const [stale, setStale] = useState(false);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<MediaFrontendError | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;
    setLoading(true);
    setError(null);
    try {
      const modalityFilter = modalityKey
        ? (modalityKey.split(',') as MediaModality[])
        : undefined;
      const res = await client.listModels({
        ...(modalityFilter ? { modality: modalityFilter } : {}),
        signal: abort.signal,
      });
      if (abort.signal.aborted) return;
      setModels(res.models);
      setStatus(res.status);
      setStale(Boolean(res.stale));
    } catch (err) {
      if (abort.signal.aborted) return;
      const fe = isMediaFrontendClientError(err) ? err.frontendError : toMediaFrontendError(err);
      setError(fe);
    } finally {
      if (!abort.signal.aborted) {
        setLoading(false);
      }
    }
  }, [client, modalityKey]);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    return () => {
      abortRef.current?.abort();
    };
  }, [enabled, refresh]);

  return {
    models,
    status,
    stale,
    loading,
    error,
    uiAction: error?.uiAction ?? 'none',
    refresh,
  };
}

export type UseMediaFormOptions = Omit<MediaFormControllerOptions, 'models'>;

export type UseMediaFormResult = MediaFormState & {
  readonly controller: MediaFormController;
  readonly setModality: (modality: MediaModality) => void;
  readonly setModel: (modelId: string) => void;
  readonly setPrompt: (prompt: string) => void;
  readonly setOperation: (operation: string) => void;
  readonly setVoice: (voice: string) => void;
  readonly setField: (key: string, value: unknown) => void;
  readonly setFields: (patch: Record<string, unknown>) => void;
  readonly setReferences: (references: readonly MediaFormReference[]) => void;
  readonly addReference: MediaFormController['addReference'];
  readonly addFiles: (files: FileList | readonly (File | Blob)[], role?: VideoImageRole) => MediaFormReference[];
  readonly setReferenceRole: (id: string, role: VideoImageRole | undefined) => void;
  readonly removeReference: (id: string) => void;
  readonly clearReferences: () => void;
  readonly reset: () => void;
  readonly buildSubmitRequest: MediaFormController['buildSubmitRequest'];
  readonly buildEstimateRequest: MediaFormController['buildEstimateRequest'];
};

export function useMediaForm(
  models: readonly NormalizedMediaModel[],
  options: UseMediaFormOptions,
): UseMediaFormResult {
  const controllerRef = useRef<MediaFormController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createMediaFormController({
      ...options,
      models,
    });
  }
  const controller = controllerRef.current;

  useEffect(() => {
    controller.setModels(models);
  }, [controller, models]);

  useEffect(() => {
    controller.setModality(options.modality);
  }, [controller, options.modality]);

  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );

  const addFiles = useCallback(
    (input: FileList | readonly (File | Blob)[], role?: VideoImageRole): MediaFormReference[] => {
      const list = Array.from(input);
      const added: MediaFormReference[] = [];
      for (const file of list) {
        const name = 'name' in file && typeof file.name === 'string' ? file.name : undefined;
        added.push(
          controller.addReference({
            kind: inferReferenceKind(file, controller.getState().modality),
            ...(role ? { role } : {}),
            file,
            ...(name ? { name } : {}),
            ...(file.type ? { mimeType: file.type } : {}),
            size: file.size,
          }),
        );
      }
      return added;
    },
    [controller],
  );

  return {
    ...state,
    controller,
    setModality: controller.setModality,
    setModel: controller.setModel,
    setPrompt: controller.setPrompt,
    setOperation: controller.setOperation,
    setVoice: controller.setVoice,
    setField: controller.setField,
    setFields: controller.setFields,
    setReferences: controller.setReferences,
    addReference: controller.addReference,
    addFiles,
    setReferenceRole: controller.setReferenceRole,
    removeReference: controller.removeReference,
    clearReferences: controller.clearReferences,
    reset: controller.reset,
    buildSubmitRequest: controller.buildSubmitRequest,
    buildEstimateRequest: controller.buildEstimateRequest,
  };
}

export type UseMediaTaskOptions = Omit<MediaTaskControllerOptions, 'client'> & {
  /** Automatically restore and resume any persisted in-flight task on mount (default `true`). */
  readonly autoRestore?: boolean;
};

export type UseMediaTaskResult = MediaTaskState & {
  readonly controller: MediaTaskController;
  readonly submit: MediaTaskController['submit'];
  readonly resume: MediaTaskController['resume'];
  readonly restore: MediaTaskController['restore'];
  readonly cancel: MediaTaskController['cancel'];
  readonly cancelTask: MediaTaskController['cancelTask'];
  readonly recoverDelivery: MediaTaskController['recoverDelivery'];
  readonly dismissTask: MediaTaskController['dismissTask'];
  readonly reset: MediaTaskController['reset'];
};

export function useMediaTask(
  client: MediaFrontendClient,
  options: UseMediaTaskOptions = {},
): UseMediaTaskResult {
  const autoRestore = options.autoRestore ?? true;
  const onSucceededRef = useRef(options.onSucceeded);
  const onErrorRef = useRef(options.onError);
  onSucceededRef.current = options.onSucceeded;
  onErrorRef.current = options.onError;

  const controllerRef = useRef<MediaTaskController | null>(null);
  const clientRef = useRef(client);
  const storageKeyRef = useRef(options.storageKey);
  if (!controllerRef.current || clientRef.current !== client || storageKeyRef.current !== options.storageKey) {
    controllerRef.current?.cancel();
    clientRef.current = client;
    storageKeyRef.current = options.storageKey;
    controllerRef.current = createMediaTaskController({
      client,
      ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxConsecutivePollErrors !== undefined
        ? { maxConsecutivePollErrors: options.maxConsecutivePollErrors }
        : {}),
      ...(options.maxTrackedTasks !== undefined ? { maxTrackedTasks: options.maxTrackedTasks } : {}),
      ...(options.storage !== undefined ? { storage: options.storage } : {}),
      ...(options.storageKey !== undefined ? { storageKey: options.storageKey } : {}),
      onSucceeded: snap => onSucceededRef.current?.(snap),
      onError: err => onErrorRef.current?.(err),
    });
  }
  const controller = controllerRef.current;

  useEffect(() => {
    if (autoRestore) {
      void controller.restore();
    }
    return () => {
      // Cancel in-flight network poll on unmount WITHOUT wiping storage so refresh recovery stays intact
      controller.cancel();
    };
  }, [controller, autoRestore]);

  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  );

  return {
    ...state,
    controller,
    submit: controller.submit,
    resume: controller.resume,
    restore: controller.restore,
    cancel: controller.cancel,
    cancelTask: controller.cancelTask,
    recoverDelivery: controller.recoverDelivery,
    dismissTask: controller.dismissTask,
    reset: controller.reset,
  };
}

export type UseMediaVoicesOptions = MediaFrontendClientOptions & {
  readonly client?: MediaFrontendClient;
  readonly model?: string;
  readonly enabled?: boolean;
};

export type UseMediaVoicesResult = {
  readonly voices: readonly MediaSpeechVoice[];
  readonly loading: boolean;
  readonly error: MediaFrontendError | null;
  readonly refresh: () => Promise<void>;
};

export function useMediaVoices(options: UseMediaVoicesOptions = {}): UseMediaVoicesResult {
  const client = useMediaFrontendClient(options);
  const enabled = options.enabled ?? true;
  const model = options.model;
  const [voices, setVoices] = useState<readonly MediaSpeechVoice[]>([]);
  const [loading, setLoading] = useState(Boolean(enabled && model));
  const [error, setError] = useState<MediaFrontendError | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    if (!model) {
      setVoices([]);
      setLoading(false);
      setError(null);
      return;
    }
    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;
    setLoading(true);
    setError(null);
    try {
      const res = await client.listVoices({ model, signal: abort.signal });
      if (abort.signal.aborted) return;
      setVoices(res.voices);
    } catch (err) {
      if (abort.signal.aborted) return;
      setError(isMediaFrontendClientError(err) ? err.frontendError : toMediaFrontendError(err));
    } finally {
      if (!abort.signal.aborted) {
        setLoading(false);
      }
    }
  }, [client, model]);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    void refresh();
    return () => {
      abortRef.current?.abort();
    };
  }, [enabled, refresh]);

  return { voices, loading, error, refresh };
}

export type UseMediaEstimateOptions = MediaFrontendClientOptions & {
  readonly client?: MediaFrontendClient;
  readonly request: MediaFrontendEstimateRequest | null | undefined;
  readonly enabled?: boolean;
  readonly debounceMs?: number;
};

export type UseMediaEstimateResult = {
  readonly estimate: MediaFrontendEstimateResponse | null;
  readonly loading: boolean;
  readonly error: MediaFrontendError | null;
};

export function useMediaEstimate(options: UseMediaEstimateOptions): UseMediaEstimateResult {
  const client = useMediaFrontendClient(options);
  const enabled = options.enabled ?? true;
  const debounceMs = options.debounceMs ?? 150;
  const serialized = options.request ? JSON.stringify(options.request) : '';
  const [estimate, setEstimate] = useState<MediaFrontendEstimateResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<MediaFrontendError | null>(null);

  useEffect(() => {
    if (!enabled || !serialized) {
      setEstimate(null);
      setLoading(false);
      setError(null);
      return;
    }
    const parsed = JSON.parse(serialized) as MediaFrontendEstimateRequest;
    const abort = new AbortController();
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const res = await client.estimate(parsed, { signal: abort.signal });
        if (abort.signal.aborted) return;
        setEstimate(res);
        setError(null);
      } catch (err) {
        if (abort.signal.aborted) return;
        setEstimate(null);
        setError(isMediaFrontendClientError(err) ? err.frontendError : toMediaFrontendError(err));
      } finally {
        if (!abort.signal.aborted) {
          setLoading(false);
        }
      }
    }, Math.max(0, debounceMs));

    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [client, enabled, serialized, debounceMs]);

  return { estimate, loading, error };
}

export type UseMediaGeneratorOptions = MediaFrontendClientOptions &
  UseMediaFormOptions &
  UseMediaTaskOptions & {
    readonly client?: MediaFrontendClient;
    readonly enabled?: boolean;
  };

export type UseMediaGeneratorResult = Omit<UseMediaFormResult, 'controller' | 'reset'> &
  Omit<UseMediaTaskResult, 'controller' | 'submit' | 'reset' | 'error' | 'uiAction'> & {
    readonly client: MediaFrontendClient;
    readonly catalogLoading: boolean;
    readonly catalogStatus: UseMediaCatalogResult['status'];
    readonly catalogStale: boolean;
    readonly catalogError: MediaFrontendError | null;
    readonly taskError: MediaFrontendError | null;
    readonly error: MediaFrontendError | null;
    readonly uiAction: MediaUiAction;
    readonly refreshCatalog: () => Promise<void>;
    readonly submit: (opts?: {
      readonly maskFile?: Blob | File | Uint8Array;
      readonly idempotencyKey?: string;
    }) => Promise<MediaFrontendTaskSnapshot | null>;
    readonly resetForm: () => void;
    readonly resetTask: () => void;
    readonly reset: () => void;
  };

/**
 * All-in-one full-stack React hook for multimodal generation pages.
 * Automatically handles catalog loading, cross-field parameter linkage, reference uploads,
 * anti-double-click protection, polling, page-refresh recovery, and unified `uiAction` errors.
 */
export function useMediaGenerator(options: UseMediaGeneratorOptions): UseMediaGeneratorResult {
  const client = useMediaFrontendClient(options);
  const catalog = useMediaCatalog({
    client,
    modality: options.modality,
    enabled: options.enabled,
  });
  const form = useMediaForm(catalog.models, {
    modality: options.modality,
    initialModel: options.initialModel,
    initialPrompt: options.initialPrompt,
    initialOperation: options.initialOperation,
    initialVoice: options.initialVoice,
    initialValues: options.initialValues,
    initialReferences: options.initialReferences,
  });
  const task = useMediaTask(client, {
    pollIntervalMs: options.pollIntervalMs,
    timeoutMs: options.timeoutMs,
    maxConsecutivePollErrors: options.maxConsecutivePollErrors,
    maxTrackedTasks: options.maxTrackedTasks,
    storage: options.storage,
    storageKey: options.storageKey ?? `opendesign.media_sdk.active_task.${options.modality}`,
    autoRestore: options.autoRestore,
    onSucceeded: options.onSucceeded,
    onError: options.onError,
  });

  const submit = useCallback(
    async (opts?: { readonly maskFile?: Blob | File | Uint8Array; readonly idempotencyKey?: string }) => {
      const current = form.controller.getState();
      if (!current.canSubmit || !current.selectedModel) {
        return null;
      }
      const request = form.buildSubmitRequest([], {
        ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
      });
      return task.submit({
        request,
        references: current.references,
        ...(opts?.maskFile ? { maskFile: opts.maskFile } : {}),
      });
    },
    [form, task],
  );

  const reset = useCallback(() => {
    form.reset();
    task.reset();
  }, [form, task]);

  const combinedError = task.error ?? catalog.error;

  const { controller: _fc, reset: resetForm, ...formPublic } = form;
  const {
    controller: _tc,
    submit: _rawSubmit,
    reset: resetTask,
    error: taskError,
    uiAction: _taskAction,
    ...taskPublic
  } = task;

  return {
    ...formPublic,
    ...taskPublic,
    client,
    catalogLoading: catalog.loading,
    catalogStatus: catalog.status,
    catalogStale: catalog.stale,
    catalogError: catalog.error,
    taskError,
    error: combinedError,
    uiAction: combinedError?.uiAction ?? 'none',
    refreshCatalog: catalog.refresh,
    submit,
    resetForm,
    resetTask,
    reset,
  };
}
