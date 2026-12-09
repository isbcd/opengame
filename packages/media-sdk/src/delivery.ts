/**
 * Runtime-agnostic Durable Delivery primitives for `@opendesignai/media-sdk`.
 *
 * Separates paid remote generation from downstream delivery (Shelf, S3, local disk, CDN copy):
 *   1. Persists `remote_succeeded` + `taskId` + `RemoteTaskOutput` to `StagingStore` BEFORE running `DeliverySink`.
 *   2. Executes delivery under an independent `deliveryTimeoutMs` (default 120s), emitting `phase: 'delivering'`.
 *   3. On delivery failure, persists `delivery_failed` preserving `taskId` + `remoteOutput`, and throws a
 *      `MediaSdkError` with `source: 'delivery'`, `category: 'delivery_failed'`, `remoteTerminal: true`,
 *      `remoteOutput`, and `deliveryRecord` — NEVER re-running paid generation.
 *   4. `recoverDelivery()` idempotently completes delivery from `StagingStore`, `DeliveryRecord`, `RemoteTaskOutput`,
 *      or remote `resume`/`getTask`, returning cached receipts if already `delivered` (unless `force: true`).
 *
 * Zero `node:*` imports: safe for Cloud, Edge/Workers, Browser, Deno, Bun, and Node 20+.
 */

import type { MediaClient } from './client.ts';
import { MediaSdkError, isMediaSdkError } from './errors.ts';
import { composeRequestSignal } from './http.ts';
import type {
  AudioTaskState,
  AuthProvider,
  DeliveryArtifactDescriptor,
  DeliveryArtifactKind,
  DeliveryErrorSummary,
  DeliveryRecord,
  DeliveryState,
  DownloadedMedia,
  ImageTaskState,
  MediaModality,
  MediaTaskResult,
  RemoteTaskOutput,
  RequestControlOptions,
  SpatialTaskState,
  StagingStore,
  VideoTaskState,
} from './types.ts';

export type {
  DeliveryArtifactDescriptor,
  DeliveryArtifactKind,
  DeliveryErrorSummary,
  DeliveryRecord,
  DeliveryState,
  MediaTaskResult,
  RemoteTaskOutput,
  StagingStore,
};

export const DEFAULT_DELIVERY_TIMEOUT_MS = 120_000;

export type ExtractRemoteTaskOutputOptions = {
  readonly modality?: MediaModality;
  /** Optional AMR media API base URL (e.g. `client.config.mediaApiBase`) to produce absolute `/content` URLs. */
  readonly mediaApiBase?: string;
  /** Include video `/last-frame` artifact (auto-detected from `raw` when omitted). */
  readonly includeLastFrame?: boolean;
};

export type DeliverySinkContext = {
  readonly client: MediaClient;
  readonly remoteOutput: RemoteTaskOutput;
  readonly artifact: DeliveryArtifactDescriptor;
  readonly index: number;
  readonly totalArtifacts: number;
  readonly downloadUrl: string;
  readonly authenticated: boolean;
  readonly signal: AbortSignal;
  readonly deadlineAt: number;
  openStream(): ReturnType<MediaClient['openDownloadStream']>;
  downloadBytes(options?: { readonly maxBytes?: number; readonly range?: string }): Promise<DownloadedMedia>;
};

export interface DeliverySink<TReceipt = unknown> {
  deliver(context: DeliverySinkContext): Promise<TReceipt> | TReceipt;
}

export type DeliverRemoteOutputOptions<TReceipt = unknown> = {
  readonly sink: DeliverySink<TReceipt>;
  readonly stagingStore?: StagingStore<TReceipt>;
  /** Independent timeout budget for the delivery phase in ms (default `120_000`). */
  readonly deliveryTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly auth?: AuthProvider;
  readonly workspaceId?: string;
  readonly scopeKey?: string;
  readonly onProgress?: RequestControlOptions['onProgress'];
};

export type DeliveredResult<TReceipt = unknown> = {
  readonly status: 'delivered';
  readonly taskId: string;
  readonly remoteOutput: RemoteTaskOutput;
  readonly receipts: readonly TReceipt[];
  readonly deliveryMs: number;
  readonly fromCache?: boolean;
  readonly deliveryRecord: DeliveryRecord<TReceipt>;
};

export type RecoverDeliveryInput<TReceipt = unknown> =
  | string
  | DeliveryRecord<TReceipt>
  | RemoteTaskOutput
  | {
      readonly taskId: string;
      readonly modality: MediaModality;
      readonly model?: string;
      readonly includeLastFrame?: boolean;
    };

export type RecoverDeliveryOptions<TReceipt = unknown> = DeliverRemoteOutputOptions<TReceipt> & {
  /** Force re-delivery even when `stagingStore` already records `state: 'delivered'` (default `false`). */
  readonly force?: boolean;
  /** Poll remote task to completion if not yet terminal when recovering from remote state (default `true`). */
  readonly waitIfIncomplete?: boolean;
  /** Optional timeout for the remote `resume`/`getTask` lookup (independent from `deliveryTimeoutMs`). */
  readonly remoteTimeoutMs?: number;
  readonly pollIntervalMs?: number;
};

export interface MemoryStagingStore<TReceipt = unknown> extends StagingStore<TReceipt> {
  get(taskId: string): DeliveryRecord<TReceipt> | undefined;
  set(record: DeliveryRecord<TReceipt>): void;
  delete(taskId: string): void;
  list(): readonly DeliveryRecord<TReceipt>[];
  clear(): void;
  readonly size: number;
}

/** Reference in-memory `StagingStore` implementation (zero external dependencies). */
export function createMemoryStagingStore<TReceipt = unknown>(): MemoryStagingStore<TReceipt> {
  const records = new Map<string, DeliveryRecord<TReceipt>>();
  return {
    get(taskId: string): DeliveryRecord<TReceipt> | undefined {
      return records.get(taskId);
    },
    set(record: DeliveryRecord<TReceipt>): void {
      records.set(record.taskId, record);
    },
    delete(taskId: string): void {
      records.delete(taskId);
    },
    list(): readonly DeliveryRecord<TReceipt>[] {
      return Array.from(records.values());
    },
    clear(): void {
      records.clear();
    },
    get size(): number {
      return records.size;
    },
  };
}

function buildApiPath(mediaApiBase: string | undefined, subPath: string): string {
  const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
  if (!mediaApiBase) return cleanSub;
  const cleanBase = mediaApiBase.replace(/\/+$/u, '');
  // Real AMR spatial endpoints return `content_path` starting with `/api/v1/media/...`;
  // strip the duplicated prefix when `mediaApiBase` already ends with `/api/v1/media`.
  if (cleanBase.endsWith('/api/v1/media') && (cleanSub === '/api/v1/media' || cleanSub.startsWith('/api/v1/media/'))) {
    return `${cleanBase}${cleanSub.slice('/api/v1/media'.length)}`;
  }
  return `${cleanBase}${cleanSub}`;
}

function inferModalityFromResult(result: MediaTaskResult): MediaModality {
  if ('domain' in result && (result.domain === '3d' || result.domain === 'world')) {
    return result.domain;
  }
  if ('downloadContent' in result && typeof result.downloadContent === 'function') {
    return 'video';
  }
  if ('downloadAll' in result && typeof result.downloadAll === 'function') {
    return 'image';
  }
  if ('downloadAsset' in result && typeof result.downloadAsset === 'function') {
    return 'audio';
  }
  if ('artifacts' in result && Array.isArray(result.artifacts)) {
    return '3d';
  }
  if ('assets' in result && Array.isArray(result.assets)) {
    const hasAudioHint =
      result.taskId.startsWith('mat_')
      || ('result' in result && result.result !== undefined)
      || result.assets.some(a => typeof a.mime_type === 'string' && a.mime_type.toLowerCase().startsWith('audio/'));
    return hasAudioHint ? 'audio' : 'image';
  }
  return 'video';
}

/**
 * Extract a portable, serializable `RemoteTaskOutput` descriptor from any image, video, audio, 3D, or world task result.
 */
export function extractRemoteTaskOutput(
  result: MediaTaskResult,
  options: ExtractRemoteTaskOutputOptions = {},
): RemoteTaskOutput {
  const modality = options.modality ?? inferModalityFromResult(result);
  const mediaApiBase = options.mediaApiBase;
  const taskId = result.taskId;
  const model = typeof result.model === 'string' && result.model ? result.model : undefined;
  const requestId =
    'requestId' in result && typeof result.requestId === 'string' && result.requestId
      ? result.requestId
      : undefined;
  const idempotencyKey =
    'idempotencyKey' in result && typeof result.idempotencyKey === 'string' && result.idempotencyKey
      ? result.idempotencyKey
      : undefined;
  const raw = result.raw && typeof result.raw === 'object' ? result.raw : {};
  const artifacts: DeliveryArtifactDescriptor[] = [];

  if (modality === 'image' || modality === 'audio') {
    const assetState = result as ImageTaskState | AudioTaskState;
    const assets = Array.isArray(assetState.assets) ? assetState.assets : [];
    const kind: DeliveryArtifactKind = modality === 'image' ? 'image' : 'audio';
    for (let i = 0; i < assets.length; i++) {
      const asset = assets[i];
      if (!asset?.url) continue;
      artifacts.push({
        name: asset.asset_id || `${modality}-${i}`,
        kind,
        url: asset.url,
        authenticated: false,
        ...(asset.asset_id ? { assetId: asset.asset_id } : {}),
        index: i,
        ...(typeof asset.mime_type === 'string' && asset.mime_type ? { mimeType: asset.mime_type } : {}),
        ...(typeof asset.size_bytes === 'number' && Number.isFinite(asset.size_bytes)
          ? { sizeBytes: asset.size_bytes }
          : {}),
        ...(typeof asset.expires_at === 'string' && asset.expires_at ? { expiresAt: asset.expires_at } : {}),
      });
    }
  } else if (modality === 'video') {
    const videoState = result as VideoTaskState;
    const directVideoUrl = typeof raw.url === 'string' && raw.url ? raw.url : undefined;
    artifacts.push({
      name: 'video',
      kind: 'video',
      url: directVideoUrl ?? buildApiPath(mediaApiBase, `/videos/tasks/${encodeURIComponent(videoState.taskId)}/content`),
      authenticated: !directVideoUrl,
      ...(typeof raw.mime_type === 'string' && raw.mime_type ? { mimeType: raw.mime_type } : {}),
    });

    const hasLastFrameHint =
      raw.return_last_frame === true
      || raw.has_last_frame === true
      || (typeof raw.last_frame_url === 'string' && raw.last_frame_url.length > 0)
      || (typeof raw.last_frame_asset_id === 'string' && raw.last_frame_asset_id.length > 0);
    const includeLastFrame =
      options.includeLastFrame === true || (options.includeLastFrame !== false && hasLastFrameHint);
    if (includeLastFrame) {
      const directLastFrameUrl = typeof raw.last_frame_url === 'string' && raw.last_frame_url ? raw.last_frame_url : undefined;
      artifacts.push({
        name: 'last-frame',
        kind: 'video_last_frame',
        url:
          directLastFrameUrl
          ?? buildApiPath(mediaApiBase, `/videos/tasks/${encodeURIComponent(videoState.taskId)}/last-frame`),
        authenticated: !directLastFrameUrl,
        ...(typeof raw.last_frame_asset_id === 'string' && raw.last_frame_asset_id
          ? { assetId: raw.last_frame_asset_id }
          : {}),
      });
    }
  } else {
    // Spatial: '3d' | 'world'
    const spatialState = result as SpatialTaskState;
    const basePath = modality === '3d' ? '/3d/tasks' : '/worlds/tasks';
    const kind: DeliveryArtifactKind = modality === '3d' ? '3d_artifact' : 'world_artifact';
    const spatialArtifacts = Array.isArray(spatialState.artifacts) ? spatialState.artifacts : [];

    if (spatialArtifacts.length === 0) {
      artifacts.push({
        name: 'default',
        kind,
        url: buildApiPath(mediaApiBase, `${basePath}/${encodeURIComponent(taskId)}/content`),
        authenticated: true,
      });
    } else {
      for (const art of spatialArtifacts) {
        const directUrl = typeof art.url === 'string' && art.url ? art.url : undefined;
        const contentPath = typeof art.content_path === 'string' && art.content_path ? art.content_path : undefined;
        let url: string;
        let authenticated: boolean;
        if (directUrl) {
          url = directUrl;
          authenticated = false;
        } else if (contentPath) {
          if (contentPath.startsWith('http://') || contentPath.startsWith('https://')) {
            url = contentPath;
            authenticated = false;
          } else {
            url = buildApiPath(mediaApiBase, contentPath);
            authenticated = true;
          }
        } else {
          url = buildApiPath(
            mediaApiBase,
            `${basePath}/${encodeURIComponent(taskId)}/content?artifact=${encodeURIComponent(art.name)}`,
          );
          authenticated = true;
        }
        artifacts.push({
          name: art.name,
          kind,
          url,
          authenticated,
          artifactName: art.name,
          ...(typeof art.mime_type === 'string' && art.mime_type ? { mimeType: art.mime_type } : {}),
          ...(typeof art.format === 'string' && art.format ? { format: art.format } : {}),
          ...(typeof art.size_bytes === 'number' && Number.isFinite(art.size_bytes)
            ? { sizeBytes: art.size_bytes }
            : {}),
        });
      }
    }
  }

  const audioResult =
    modality === 'audio' && 'result' in result && result.result && typeof result.result === 'object'
      ? (result.result as Record<string, unknown>)
      : undefined;

  return {
    taskId,
    modality,
    ...(model ? { model } : {}),
    status: result.status,
    ...(requestId ? { requestId } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    artifacts,
    ...(audioResult ? { metadata: audioResult } : {}),
    capturedAt: Date.now(),
  };
}

function resolveArtifactDownloadUrl(
  client: MediaClient,
  remoteOutput: RemoteTaskOutput,
  artifact: DeliveryArtifactDescriptor,
): string {
  const mediaApiBase = client.config.mediaApiBase.replace(/\/+$/u, '');
  const originBase = client.config.originBase.replace(/\/+$/u, '');
  if (artifact.url) {
    if (artifact.url.startsWith('http://') || artifact.url.startsWith('https://')) {
      return artifact.url;
    }
    if (artifact.url.startsWith('/api/v1/media/')) {
      return `${originBase}${artifact.url}`;
    }
    if (artifact.url.startsWith('/')) {
      return `${mediaApiBase}${artifact.url}`;
    }
    return `${mediaApiBase}/${artifact.url}`;
  }

  const id = encodeURIComponent(remoteOutput.taskId);
  switch (artifact.kind) {
    case 'video':
      return `${mediaApiBase}/videos/tasks/${id}/content`;
    case 'video_last_frame':
      return `${mediaApiBase}/videos/tasks/${id}/last-frame`;
    case '3d_artifact': {
      const q = artifact.artifactName ? `?artifact=${encodeURIComponent(artifact.artifactName)}` : '';
      return `${mediaApiBase}/3d/tasks/${id}/content${q}`;
    }
    case 'world_artifact': {
      const q = artifact.artifactName ? `?artifact=${encodeURIComponent(artifact.artifactName)}` : '';
      return `${mediaApiBase}/worlds/tasks/${id}/content${q}`;
    }
    case 'image':
    case 'audio':
      if (artifact.assetId) {
        return `${mediaApiBase}/assets/${encodeURIComponent(artifact.assetId)}/content`;
      }
      throw new MediaSdkError(`Delivery artifact "${artifact.name}" for task ${remoteOutput.taskId} has no downloadable URL`, {
        code: 'delivery_failed',
        source: 'delivery',
        category: 'delivery_failed',
        retryable: false,
        remoteTerminal: true,
        taskId: remoteOutput.taskId,
      });
  }
}

function normalizeRemoteOutputUrls(client: MediaClient, remoteOutput: RemoteTaskOutput): RemoteTaskOutput {
  return {
    ...remoteOutput,
    artifacts: remoteOutput.artifacts.map(artifact => ({
      ...artifact,
      url: resolveArtifactDownloadUrl(client, remoteOutput, artifact),
    })),
  };
}

async function runWithDeliverySignal<T>(
  signal: AbortSignal,
  didTimeout: () => boolean,
  deliveryTimeoutMs: number,
  taskId: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const buildSignalError = () =>
    didTimeout()
      ? new MediaSdkError(`Media delivery for task ${taskId} timed out after ${deliveryTimeoutMs}ms`, {
          code: 'delivery_timeout',
          source: 'delivery',
          category: 'delivery_failed',
          retryable: true,
          remoteTerminal: true,
          taskId,
          cause: signal.reason,
        })
      : new MediaSdkError(`Media delivery for task ${taskId} aborted`, {
          code: 'aborted',
          source: 'delivery',
          category: 'delivery_failed',
          retryable: false,
          remoteTerminal: true,
          taskId,
          cause: signal.reason,
        });

  if (signal.aborted) {
    throw buildSignalError();
  }

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(buildSignalError());
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    const work = Promise.resolve().then(() => fn());
    // Prevent unhandled rejection if slow sink rejects after delivery timeout wins the race.
    work.catch(() => {});
    return await Promise.race([work, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function isExpiredDeliveryError(err: MediaSdkError | undefined): boolean {
  if (!err) return false;
  return (
    err.status === 410
    || err.code === 'video_content_expired'
    || err.code === 'video_task_not_found'
    || err.code === 'content_expired'
  );
}

/**
 * Durably deliver an already-succeeded remote media task output to a `DeliverySink`.
 *
 * Persists `remote_succeeded` to `stagingStore` BEFORE invoking `sink.deliver(...)`, runs delivery
 * under an independent `deliveryTimeoutMs` (default 120s), and preserves `taskId` + `remoteOutput`
 * on failure so callers can call `recoverDelivery()` without re-running paid remote generation.
 */
export async function deliverRemoteOutput<TReceipt = unknown>(
  client: MediaClient,
  remoteOutput: RemoteTaskOutput,
  options: DeliverRemoteOutputOptions<TReceipt>,
): Promise<DeliveredResult<TReceipt>> {
  const deliveryTimeoutMs =
    typeof options.deliveryTimeoutMs === 'number' && Number.isFinite(options.deliveryTimeoutMs)
      ? Math.max(1, Math.floor(options.deliveryTimeoutMs))
      : DEFAULT_DELIVERY_TIMEOUT_MS;

  const normalizedOutput = normalizeRemoteOutputUrls(client, remoteOutput);
  const startedAt = Date.now();
  const existing = await options.stagingStore?.get(normalizedOutput.taskId);
  const attempts = (existing?.attempts ?? 0) + 1;
  const createdAt = existing?.createdAt ?? startedAt;

  const stagedRecord: DeliveryRecord<TReceipt> = {
    state: 'remote_succeeded',
    taskId: normalizedOutput.taskId,
    modality: normalizedOutput.modality,
    ...(normalizedOutput.model ? { model: normalizedOutput.model } : {}),
    remoteOutput: normalizedOutput,
    attempts,
    createdAt,
    updatedAt: startedAt,
  };

  try {
    await options.stagingStore?.set(stagedRecord);
  } catch (stageErr) {
    throw new MediaSdkError(
      `Failed to persist remote_succeeded staging record for task ${normalizedOutput.taskId}: ${stageErr instanceof Error ? stageErr.message : String(stageErr)}`,
      {
        code: 'staging_failed',
        source: 'delivery',
        category: 'delivery_failed',
        retryable: true,
        remoteTerminal: true,
        taskId: normalizedOutput.taskId,
        remoteOutput: normalizedOutput,
        deliveryRecord: stagedRecord,
        cause: stageErr,
      },
    );
  }

  await options.onProgress?.({
    phase: 'delivering',
    modality: normalizedOutput.modality,
    model: normalizedOutput.model,
    taskId: normalizedOutput.taskId,
    attempt: attempts,
  });

  const deliveryDeadlineAt = Date.now() + deliveryTimeoutMs;
  const composed = composeRequestSignal(options.signal, deliveryTimeoutMs, deliveryDeadlineAt);

  try {
    const receipts: TReceipt[] = [];
    const totalArtifacts = normalizedOutput.artifacts.length;

    for (let index = 0; index < totalArtifacts; index++) {
      const artifact = normalizedOutput.artifacts[index];
      const downloadUrl = resolveArtifactDownloadUrl(client, normalizedOutput, artifact);
      const context: DeliverySinkContext = {
        client,
        remoteOutput: normalizedOutput,
        artifact,
        index,
        totalArtifacts,
        downloadUrl,
        authenticated: artifact.authenticated,
        signal: composed.signal,
        deadlineAt: deliveryDeadlineAt,
        openStream: () =>
          client.openDownloadStream(downloadUrl, {
            authenticated: artifact.authenticated,
            signal: composed.signal,
            deadlineAt: deliveryDeadlineAt,
            auth: options.auth,
            workspaceId: options.workspaceId,
            scopeKey: options.scopeKey,
          }),
        downloadBytes: (dlOpts = {}) =>
          client.downloadUrl(downloadUrl, {
            authenticated: artifact.authenticated,
            range: dlOpts.range,
            maxBytes: dlOpts.maxBytes,
            signal: composed.signal,
            deadlineAt: deliveryDeadlineAt,
            auth: options.auth,
            workspaceId: options.workspaceId,
            scopeKey: options.scopeKey,
            onProgress: options.onProgress,
          }),
      };

      const receipt = await runWithDeliverySignal(
        composed.signal,
        composed.didTimeout,
        deliveryTimeoutMs,
        normalizedOutput.taskId,
        () => options.sink.deliver(context),
      );
      receipts.push(receipt);
    }

    const finishedAt = Date.now();
    const deliveryMs = Math.max(0, finishedAt - startedAt);
    const deliveredRecord: DeliveryRecord<TReceipt> = {
      state: 'delivered',
      taskId: normalizedOutput.taskId,
      modality: normalizedOutput.modality,
      ...(normalizedOutput.model ? { model: normalizedOutput.model } : {}),
      remoteOutput: normalizedOutput,
      receipts,
      attempts,
      createdAt,
      updatedAt: finishedAt,
      deliveredAt: finishedAt,
    };

    try {
      await options.stagingStore?.set(deliveredRecord);
    } catch (stageErr) {
      throw new MediaSdkError(
        `Delivered task ${normalizedOutput.taskId} but failed to update staging store: ${stageErr instanceof Error ? stageErr.message : String(stageErr)}`,
        {
          code: 'staging_failed',
          source: 'delivery',
          category: 'delivery_failed',
          retryable: true,
          remoteTerminal: true,
          taskId: normalizedOutput.taskId,
          remoteOutput: normalizedOutput,
          deliveryRecord: deliveredRecord,
          cause: stageErr,
        },
      );
    }

    return {
      status: 'delivered',
      taskId: normalizedOutput.taskId,
      remoteOutput: normalizedOutput,
      receipts,
      deliveryMs,
      deliveryRecord: deliveredRecord,
    };
  } catch (err) {
    if (isMediaSdkError(err) && err.code === 'staging_failed' && err.deliveryRecord?.state === 'delivered') {
      throw err;
    }

    const sdkErr = isMediaSdkError(err) ? err : undefined;
    const isTimeout = composed.didTimeout() || sdkErr?.code === 'delivery_timeout' || sdkErr?.code === 'timeout';
    const isAborted = Boolean(options.signal?.aborted) || sdkErr?.code === 'aborted';
    const isExpired = isExpiredDeliveryError(sdkErr);

    const code = isTimeout
      ? 'delivery_timeout'
      : isAborted
        ? 'aborted'
        : sdkErr?.code && sdkErr.code !== 'unknown_error'
          ? sdkErr.code
          : 'delivery_failed';
    const retryable =
      isAborted || isExpired
        ? false
        : isTimeout
          ? true
          : sdkErr !== undefined
            ? sdkErr.retryable
            : true;
    const status = sdkErr?.status;
    const baseMsg = isTimeout
      ? `Media delivery for task ${normalizedOutput.taskId} timed out after ${deliveryTimeoutMs}ms`
      : isAborted
        ? `Media delivery for task ${normalizedOutput.taskId} aborted`
        : err instanceof Error
          ? err.message
          : String(err);

    const errorSummary: DeliveryErrorSummary = {
      code,
      category: 'delivery_failed',
      message: baseMsg,
      retryable,
      ...(status !== undefined ? { status } : {}),
    };

    const failedRecord: DeliveryRecord<TReceipt> = {
      state: 'delivery_failed',
      taskId: normalizedOutput.taskId,
      modality: normalizedOutput.modality,
      ...(normalizedOutput.model ? { model: normalizedOutput.model } : {}),
      remoteOutput: normalizedOutput,
      attempts,
      lastError: errorSummary,
      createdAt,
      updatedAt: Date.now(),
    };

    try {
      await options.stagingStore?.set(failedRecord);
    } catch {
      // Preserve the primary delivery failure with `failedRecord` attached on the thrown error.
    }

    throw new MediaSdkError(
      `Delivery failed after remote task ${normalizedOutput.taskId} succeeded (${code}): ${baseMsg}`,
      {
        code,
        source: 'delivery',
        category: 'delivery_failed',
        status,
        retryable,
        remoteTerminal: true,
        taskId: normalizedOutput.taskId,
        requestId: sdkErr?.requestId ?? normalizedOutput.requestId,
        remoteOutput: normalizedOutput,
        deliveryRecord: failedRecord,
        cause: err,
      },
    );
  } finally {
    composed.cleanup();
  }
}

function isDeliveryRecord<TReceipt>(value: unknown): value is DeliveryRecord<TReceipt> {
  return (
    value !== null
    && typeof value === 'object'
    && 'state' in value
    && 'remoteOutput' in value
    && typeof (value as { state?: unknown }).state === 'string'
  );
}

function isRemoteTaskOutput(value: unknown): value is RemoteTaskOutput {
  return (
    value !== null
    && typeof value === 'object'
    && 'taskId' in value
    && 'modality' in value
    && 'artifacts' in value
    && Array.isArray((value as { artifacts?: unknown }).artifacts)
  );
}

function cachedDeliveredResult<TReceipt>(record: DeliveryRecord<TReceipt>): DeliveredResult<TReceipt> {
  return {
    status: 'delivered',
    taskId: record.taskId,
    remoteOutput: record.remoteOutput,
    receipts: record.receipts ?? [],
    deliveryMs: 0,
    fromCache: true,
    deliveryRecord: record,
  };
}

async function fetchRemoteResultForRecovery(
  client: MediaClient,
  target: { readonly taskId: string; readonly modality: MediaModality; readonly model?: string },
  options: RecoverDeliveryOptions<unknown>,
): Promise<MediaTaskResult> {
  const waitIfIncomplete = options.waitIfIncomplete !== false;
  const remoteControls = {
    signal: options.signal,
    timeoutMs: options.remoteTimeoutMs,
    pollIntervalMs: options.pollIntervalMs,
    auth: options.auth,
    workspaceId: options.workspaceId,
    scopeKey: options.scopeKey,
    onProgress: options.onProgress,
    ...(target.model ? { model: target.model } : {}),
  };

  if (waitIfIncomplete) {
    switch (target.modality) {
      case 'image':
        return client.images.resume(target.taskId, remoteControls);
      case 'video':
        return client.videos.resume(target.taskId, remoteControls);
      case 'audio':
        return client.audio.resume(target.taskId, remoteControls);
      case '3d':
        return client.threeD.resume(target.taskId, remoteControls);
      case 'world':
        return client.worlds.resume(target.taskId, remoteControls);
    }
  }

  let state: MediaTaskResult;
  switch (target.modality) {
    case 'image':
      state = await client.images.getTask(target.taskId, remoteControls);
      break;
    case 'video':
      state = await client.videos.getTask(target.taskId, remoteControls);
      break;
    case 'audio':
      state = await client.audio.getTask(target.taskId, remoteControls);
      break;
    case '3d':
      state = await client.threeD.getTask(target.taskId, remoteControls);
      break;
    case 'world':
      state = await client.worlds.getTask(target.taskId, remoteControls);
      break;
  }
  const normalizedStatus = state.status.trim().toLowerCase();
  if (normalizedStatus !== 'succeeded' && normalizedStatus !== 'completed') {
    throw new MediaSdkError(
      `Remote ${target.modality} task ${target.taskId} is not ready for delivery (status: ${state.status})`,
      {
        code: 'task_not_ready',
        source: 'delivery',
        category: 'delivery_failed',
        retryable: normalizedStatus !== 'failed' && normalizedStatus !== 'expired' && normalizedStatus !== 'cancelled' && normalizedStatus !== 'canceled',
        remoteTerminal: normalizedStatus === 'failed' || normalizedStatus === 'expired' || normalizedStatus === 'cancelled' || normalizedStatus === 'canceled',
        taskId: target.taskId,
      },
    );
  }
  return state;
}

function hasExpiredSignedArtifact(output: RemoteTaskOutput, now = Date.now(), safetyWindowMs = 30_000): boolean {
  return output.artifacts.some(art => {
    if (typeof art.expiresAt !== 'string' || !art.expiresAt.trim()) return false;
    const expiresMs = Date.parse(art.expiresAt);
    return Number.isFinite(expiresMs) && expiresMs <= now + safetyWindowMs;
  });
}

function isExpiredDownloadError(error: unknown): boolean {
  if (!isMediaSdkError(error)) return false;
  const check = (err: MediaSdkError): boolean =>
    (err.source === 'download' && (err.status === 403 || err.status === 410))
    || err.code === 'content_expired'
    || err.code === 'video_content_expired';
  if (check(error)) return true;
  if (isMediaSdkError(error.cause) && check(error.cause)) return true;
  return false;
}

async function refreshRemoteOutputForRecovery<TReceipt>(
  client: MediaClient,
  target: {
    readonly taskId: string;
    readonly modality: MediaModality;
    readonly model?: string;
    readonly includeLastFrame?: boolean;
  },
  options: RecoverDeliveryOptions<TReceipt>,
): Promise<RemoteTaskOutput> {
  const remoteResult = await fetchRemoteResultForRecovery(
    client,
    { taskId: target.taskId, modality: target.modality, model: target.model },
    options,
  );
  const extracted = extractRemoteTaskOutput(remoteResult, {
    modality: target.modality,
    mediaApiBase: client.config.mediaApiBase,
    includeLastFrame: target.includeLastFrame,
  });
  return !extracted.model && target.model ? { ...extracted, model: target.model } : extracted;
}

async function deliverWithSignedUrlRefresh<TReceipt>(
  client: MediaClient,
  output: RemoteTaskOutput,
  options: RecoverDeliveryOptions<TReceipt>,
  alreadyRefreshed = false,
): Promise<DeliveredResult<TReceipt>> {
  let activeOutput = output;
  let refreshed = alreadyRefreshed;
  if (!refreshed && hasExpiredSignedArtifact(activeOutput)) {
    activeOutput = await refreshRemoteOutputForRecovery(
      client,
      { taskId: activeOutput.taskId, modality: activeOutput.modality, model: activeOutput.model },
      options,
    );
    refreshed = true;
  }
  try {
    return await deliverRemoteOutput(client, activeOutput, options);
  } catch (error) {
    if (!refreshed && isExpiredDownloadError(error)) {
      const nextOutput = await refreshRemoteOutputForRecovery(
        client,
        { taskId: activeOutput.taskId, modality: activeOutput.modality, model: activeOutput.model },
        options,
      );
      return deliverRemoteOutput(client, nextOutput, options);
    }
    throw error;
  }
}

/**
 * Idempotently recover delivery of an already-submitted remote media task WITHOUT re-submitting generation.
 *
 * Accepts:
 *   - `taskId` string (resolved from `options.stagingStore`)
 *   - `DeliveryRecord<TReceipt>`
 *   - `RemoteTaskOutput`
 *   - `{ taskId, modality, model?, includeLastFrame? }` (checks `stagingStore` first; falls back to remote `resume`/`getTask`)
 *
 * If the task is already recorded as `delivered` in `stagingStore` (and `!options.force`), returns the cached
 * delivered result idempotently without re-invoking the sink or remote API.
 */
export async function recoverDelivery<TReceipt = unknown>(
  client: MediaClient,
  input: RecoverDeliveryInput<TReceipt>,
  options: RecoverDeliveryOptions<TReceipt>,
): Promise<DeliveredResult<TReceipt>> {
  const force = options.force === true;

  // 1. Task ID string -> resolve from stagingStore
  if (typeof input === 'string') {
    const taskId = input.trim();
    const record = await options.stagingStore?.get(taskId);
    if (!record) {
      throw new MediaSdkError(
        `No staging record found for task "${taskId}". Provide stagingStore containing the record or pass { taskId, modality } to recover from remote state.`,
        {
          code: 'staging_record_not_found',
          source: 'delivery',
          category: 'delivery_failed',
          retryable: false,
          taskId: taskId || undefined,
        },
      );
    }
    if (!force && record.state === 'delivered' && record.receipts !== undefined) {
      return cachedDeliveredResult(record);
    }
    return deliverWithSignedUrlRefresh(client, record.remoteOutput, options);
  }

  // 2. DeliveryRecord -> check store or record state for idempotent short-circuit
  if (isDeliveryRecord<TReceipt>(input)) {
    const stored = await options.stagingStore?.get(input.taskId);
    if (!force && stored?.state === 'delivered' && stored.receipts !== undefined) {
      return cachedDeliveredResult(stored);
    }
    if (!force && input.state === 'delivered' && input.receipts !== undefined) {
      return cachedDeliveredResult(input);
    }
    return deliverWithSignedUrlRefresh(client, stored?.remoteOutput ?? input.remoteOutput, options);
  }

  // 3. RemoteTaskOutput -> check store for idempotent short-circuit, otherwise deliver
  if (isRemoteTaskOutput(input)) {
    const stored = await options.stagingStore?.get(input.taskId);
    if (!force && stored?.state === 'delivered' && stored.receipts !== undefined) {
      return cachedDeliveredResult(stored);
    }
    return deliverWithSignedUrlRefresh(client, input, options);
  }

  // 4. Remote reference `{ taskId, modality, model?, includeLastFrame? }`
  const taskId = input.taskId.trim();
  const stored = await options.stagingStore?.get(taskId);
  if (!force && stored?.state === 'delivered' && stored.receipts !== undefined) {
    return cachedDeliveredResult(stored);
  }
  if (stored?.remoteOutput && !force && !hasExpiredSignedArtifact(stored.remoteOutput)) {
    return deliverWithSignedUrlRefresh(client, stored.remoteOutput, options);
  }

  const remoteOutput = await refreshRemoteOutputForRecovery(
    client,
    {
      taskId,
      modality: input.modality,
      model: input.model,
      includeLastFrame: input.includeLastFrame,
    },
    options,
  );

  return deliverWithSignedUrlRefresh(client, remoteOutput, options, true);
}
