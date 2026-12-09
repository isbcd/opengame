/**
 * Unified ADR 0005 three-step upload engine supporting Images (<=30 MiB), Audios (<=15 MiB), and Videos (<=200 MiB).
 *
 * Key production invariants preserved from OpenGame:
 *   1. Magic-byte MIME sniffing when mimeType is omitted, enforced against AMR's `SUPPORTED_UPLOAD_MIME_TYPES`.
 *   2. Never auto-retry `POST /api/v1/media/uploads` (allocates a fresh asset_id every call).
 *   3. Presigned storage `PUT` sends NO `Authorization` header, sets `redirect: 'error'`, retries transient 5xx/429/network only (never 4xx).
 *   4. `POST /api/v1/media/uploads/:assetId/commit` is naturally state-idempotent in AMR (re-HEADs storage and marks `ready`; AMR does not wrap `/commit` in `withMediaIdempotency`). The SDK still sends `Idempotency-Key` and safely retries transient transport drops or gateway 409 `request_in_progress`.
 *   5. Optional `prepareUpload` hook supports alpha-preserving compression AND single-shot HTTP 413 `asset_too_large` recovery.
 */

import { MediaSdkError, isMediaSdkError, parseUpstreamError } from './errors.ts';
import {
  assertSafeDownloadUrl,
  composeRequestSignal,
  createIdempotencyKey,
  deriveChildIdempotencyKey,
  isTransientTransportError,
  retryIdempotentSubmit,
  retryRead,
  validateIdempotencyKey,
  type ResolvedClientContext,
} from './http.ts';
import {
  AMR_DEFAULT_UPLOAD_LIMITS,
  SUPPORTED_UPLOAD_MIME_TYPES,
  detectMediaType,
  detectUploadMime,
  uploadKindForMime,
} from './media-type.ts';
import type {
  BinaryUploadSource,
  MediaAssetInput,
  MediaUploadInput,
  ReplayableStreamUploadSource,
  SingleUseStreamUploadSource,
  UploadMediaKind,
  UploadOptions,
  UploadedAsset,
} from './types.ts';

const SAFE_ASSET_ID_PATTERN = /^[a-zA-Z0-9_-]{1,180}$/;
const LEGACY_413_RECOVERY_BUDGET_BYTES = 2 * 1024 * 1024;

type NormalizedBinaryInput = {
  readonly mode: 'binary';
  readonly bytes: Uint8Array;
  readonly mimeType?: string;
  readonly filename?: string;
  readonly sha256?: string;
};

type NormalizedStreamInput = {
  readonly mode: 'stream';
  readonly byteLength: number;
  readonly mimeType: string;
  readonly filename?: string;
  readonly sha256?: string;
  readonly replayable: boolean;
  readonly openStream: () => ReadableStream<Uint8Array>;
};

type NormalizedUploadInput = NormalizedBinaryInput | NormalizedStreamInput;

function isAssetIdRef(input: MediaAssetInput): input is { readonly assetId: string } {
  return (
    Boolean(input)
    && typeof input === 'object'
    && 'assetId' in input
    && typeof (input as { assetId?: unknown }).assetId === 'string'
  );
}

/**
 * Tracks single-use `ReadableStream` / `AsyncIterable` instances across upload calls so a consumed
 * stream fails fast locally BEFORE `POST /uploads` can allocate an orphan `asset_id`.
 */
const consumedSingleUseStreams = new WeakSet<object>();

function isReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
  return (
    Boolean(value)
    && typeof value === 'object'
    && typeof (value as { getReader?: unknown }).getReader === 'function'
  );
}

function isAsyncIterable(value: unknown): value is AsyncIterable<Uint8Array> {
  return (
    Boolean(value)
    && typeof value === 'object'
    && typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'
  );
}

function isReplayableStreamSource(value: unknown): value is ReplayableStreamUploadSource {
  return (
    value !== null
    && typeof value === 'object'
    && 'createStream' in value
    && typeof (value as { createStream?: unknown }).createStream === 'function'
  );
}

function isSingleUseStreamSource(value: unknown): value is SingleUseStreamUploadSource {
  return (
    value !== null
    && typeof value === 'object'
    && 'stream' in value
    && (value as { stream?: unknown }).stream !== undefined
  );
}

/** Pure-JS `AsyncIterable<Uint8Array>` -> `ReadableStream<Uint8Array>` adapter (zero `node:*`). */
function toWebReadableStream(
  source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
): ReadableStream<Uint8Array> {
  if (isReadableStream(source)) {
    return source;
  }
  let iterator: AsyncIterator<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!iterator) {
          iterator = source[Symbol.asyncIterator]();
        }
        for (;;) {
          const next = await iterator.next();
          if (next.done) {
            controller.close();
            return;
          }
          const chunk = next.value;
          if (!chunk || chunk.byteLength === 0) continue;
          controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
          return;
        }
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel() {
      if (iterator && typeof iterator.return === 'function') {
        await iterator.return().catch(() => {});
      }
    },
  });
}

function assertValidStreamByteLength(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw <= 0) {
    throw new MediaSdkError('Streaming upload requires a positive integer byteLength (> 0)', {
      code: 'invalid_request',
      source: 'local',
      invalidParam: 'byteLength',
    });
  }
  return raw;
}

function assertProvidedStreamMime(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new MediaSdkError('Streaming upload requires a non-empty mimeType', {
      code: 'invalid_request',
      source: 'local',
      invalidParam: 'mimeType',
    });
  }
  return raw.trim().toLowerCase().split(';')[0]?.trim() || '';
}

async function normalizeUploadInput(
  source: MediaUploadInput,
  options?: UploadOptions,
): Promise<NormalizedUploadInput> {
  // 1. Direct ReadableStream<Uint8Array> (requires options.byteLength + options.mimeType)
  if (isReadableStream(source)) {
    if (consumedSingleUseStreams.has(source)) {
      throw new MediaSdkError('Single-use upload stream was already consumed and cannot be replayed', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'stream',
        retryable: false,
        nonRequeueable: true,
      });
    }
    if (source.locked) {
      throw new MediaSdkError('Cannot upload a locked ReadableStream', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'stream',
        retryable: false,
        nonRequeueable: true,
      });
    }
    const byteLength = assertValidStreamByteLength(options?.byteLength);
    const mimeType = assertProvidedStreamMime(options?.mimeType);
    let consumed = false;
    return {
      mode: 'stream',
      byteLength,
      mimeType,
      filename: options?.filename,
      sha256: options?.sha256,
      replayable: false,
      openStream: () => {
        if (consumed || consumedSingleUseStreams.has(source)) {
          throw new MediaSdkError('Single-use upload stream cannot be replayed', {
            code: 'invalid_request',
            source: 'local',
            invalidParam: 'stream',
            retryable: false,
            nonRequeueable: true,
          });
        }
        consumed = true;
        consumedSingleUseStreams.add(source);
        return source;
      },
    };
  }

  // 2. Replayable stream factory `{ createStream, byteLength, mimeType, ... }`
  if (isReplayableStreamSource(source)) {
    const byteLength = assertValidStreamByteLength(source.byteLength ?? options?.byteLength);
    const mimeType = assertProvidedStreamMime(options?.mimeType ?? source.mimeType);
    return {
      mode: 'stream',
      byteLength,
      mimeType,
      filename: options?.filename ?? source.filename,
      sha256: options?.sha256 ?? source.sha256,
      replayable: true,
      openStream: () => {
        const raw = source.createStream();
        if (!isReadableStream(raw) && !isAsyncIterable(raw)) {
          throw new MediaSdkError('createStream() must return a ReadableStream<Uint8Array> or AsyncIterable<Uint8Array>', {
            code: 'invalid_request',
            source: 'local',
            invalidParam: 'createStream',
          });
        }
        if (isReadableStream(raw) && raw.locked) {
          throw new MediaSdkError('createStream() returned an already-locked ReadableStream', {
            code: 'invalid_request',
            source: 'local',
            invalidParam: 'createStream',
          });
        }
        return toWebReadableStream(raw);
      },
    };
  }

  // 3. Single-use stream wrapper `{ stream, byteLength, mimeType, ... }`
  if (isSingleUseStreamSource(source)) {
    const rawStream = source.stream;
    if (!isReadableStream(rawStream) && !isAsyncIterable(rawStream)) {
      throw new MediaSdkError('Upload stream must be a ReadableStream<Uint8Array> or AsyncIterable<Uint8Array>', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'stream',
      });
    }
    if (consumedSingleUseStreams.has(rawStream as object)) {
      throw new MediaSdkError('Single-use upload stream was already consumed and cannot be replayed', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'stream',
        retryable: false,
        nonRequeueable: true,
      });
    }
    if (isReadableStream(rawStream) && rawStream.locked) {
      throw new MediaSdkError('Cannot upload a locked ReadableStream', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'stream',
        retryable: false,
        nonRequeueable: true,
      });
    }
    const byteLength = assertValidStreamByteLength(source.byteLength ?? options?.byteLength);
    const mimeType = assertProvidedStreamMime(options?.mimeType ?? source.mimeType);
    let consumed = false;
    return {
      mode: 'stream',
      byteLength,
      mimeType,
      filename: options?.filename ?? source.filename,
      sha256: options?.sha256 ?? source.sha256,
      replayable: false,
      openStream: () => {
        if (consumed || consumedSingleUseStreams.has(rawStream as object)) {
          throw new MediaSdkError('Single-use upload stream cannot be replayed', {
            code: 'invalid_request',
            source: 'local',
            invalidParam: 'stream',
            retryable: false,
            nonRequeueable: true,
          });
        }
        consumed = true;
        consumedSingleUseStreams.add(rawStream as object);
        return toWebReadableStream(rawStream);
      },
    };
  }

  // 4. Buffered binary inputs (Uint8Array | ArrayBuffer | Blob | { bytes })
  const binarySource = source as BinaryUploadSource;
  if (binarySource instanceof Uint8Array) {
    return { mode: 'binary', bytes: binarySource, mimeType: options?.mimeType, filename: options?.filename, sha256: options?.sha256 };
  }
  if (binarySource instanceof ArrayBuffer) {
    return { mode: 'binary', bytes: new Uint8Array(binarySource), mimeType: options?.mimeType, filename: options?.filename, sha256: options?.sha256 };
  }
  if (typeof Blob !== 'undefined' && binarySource instanceof Blob) {
    const bytes = new Uint8Array(await binarySource.arrayBuffer());
    const blobMime = binarySource.type?.trim() || undefined;
    const maybeName = (binarySource as unknown as { name?: unknown }).name;
    const blobName = typeof maybeName === 'string' && maybeName ? maybeName : undefined;
    return {
      mode: 'binary',
      bytes,
      mimeType: options?.mimeType ?? blobMime,
      filename: options?.filename ?? blobName,
      sha256: options?.sha256,
    };
  }
  if (binarySource && typeof binarySource === 'object' && 'bytes' in binarySource) {
    const record = binarySource as { readonly bytes: unknown; readonly mimeType?: string; readonly filename?: string };
    if (record.bytes instanceof Uint8Array || record.bytes instanceof ArrayBuffer) {
      const rawBytes = record.bytes instanceof Uint8Array ? record.bytes : new Uint8Array(record.bytes);
      return {
        mode: 'binary',
        bytes: rawBytes,
        mimeType: options?.mimeType ?? record.mimeType,
        filename: options?.filename ?? record.filename,
        sha256: options?.sha256,
      };
    }
  }
  throw new MediaSdkError(
    'Unsupported upload input; expected Uint8Array, ArrayBuffer, Blob, { bytes }, ReadableStream, { stream }, or { createStream }',
    {
      code: 'invalid_request',
      source: 'local',
    },
  );
}

function resolveUploadLimitBytes(ctx: ResolvedClientContext, kind: UploadMediaKind): number {
  const override = ctx.options.maxUploadBytes?.[kind];
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  return AMR_DEFAULT_UPLOAD_LIMITS[kind];
}

export function createUploadsNamespace(ctx: ResolvedClientContext) {
  const upload = async (source: MediaUploadInput, options: UploadOptions = {}): Promise<UploadedAsset> => {
    const normalized = await normalizeUploadInput(source, options);

    const effectiveDeadline =
      options.deadlineAt !== undefined && options.timeoutMs !== undefined
        ? Math.min(options.deadlineAt, Date.now() + options.timeoutMs)
        : options.deadlineAt !== undefined
          ? options.deadlineAt
          : options.timeoutMs !== undefined
            ? Date.now() + options.timeoutMs
            : undefined;

    const assertWithinDeadline = () => {
      if (effectiveDeadline !== undefined && Date.now() >= effectiveDeadline) {
        throw new MediaSdkError('Media upload timed out', {
          code: 'timeout',
          source: 'api',
          retryable: true,
        });
      }
    };

    const baseKey = options.idempotencyKey
      ? validateIdempotencyKey(options.idempotencyKey)
      : createIdempotencyKey('upl');

    const executeThreeStep = async (
      payload:
        | { readonly mode: 'binary'; readonly bytes: Uint8Array }
        | { readonly mode: 'stream'; readonly byteLength: number; readonly replayable: boolean; readonly openStream: () => ReadableStream<Uint8Array> },
      mime: string,
      kind: UploadMediaKind,
      keySuffix: string,
      sha256?: string,
    ): Promise<UploadedAsset> => {
      const byteLength = payload.mode === 'binary' ? payload.bytes.byteLength : payload.byteLength;
      assertWithinDeadline();
      await ctx.emitProgress({ phase: 'uploading' }, options.onProgress);

      // Step 1: Presign — NEVER auto-retried because AMR allocates a new asset_id per POST /uploads.
      const createKey = keySuffix ? deriveChildIdempotencyKey(baseKey, keySuffix) : baseKey;
      const buildApiHeaders = (idempotencyKey: string): Record<string, string> => {
        const merged: Record<string, string> = {};
        if (options.headers) {
          for (const [key, value] of Object.entries(options.headers)) {
            if (key.toLowerCase() === 'idempotency-key') continue;
            merged[key] = value;
          }
        }
        merged['Idempotency-Key'] = idempotencyKey;
        return merged;
      };
      const { data: created } = await ctx.apiJson<{
        asset_id?: unknown;
        upload_url?: unknown;
        upload_expires_in_seconds?: unknown;
      }>('/uploads', {
        method: 'POST',
        headers: buildApiHeaders(createKey),
        body: JSON.stringify({ size_bytes: byteLength, mime_type: mime }),
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? ctx.timeouts.request,
        deadlineAt: effectiveDeadline,
        auth: options.auth,
        workspaceId: options.workspaceId,
        scopeKey: options.scopeKey,
        maxResponseBytes: options.maxResponseBytes,
      });

      const assetId = typeof created.asset_id === 'string' ? created.asset_id : '';
      const uploadUrl = typeof created.upload_url === 'string' ? created.upload_url : '';
      if (!SAFE_ASSET_ID_PATTERN.test(assetId) || !uploadUrl) {
        throw new MediaSdkError('OpenDesign Media API did not return a valid upload target', {
          code: 'invalid_upload_target',
          source: 'api',
        });
      }
      const safePutUrl = assertSafeDownloadUrl(uploadUrl, ctx.allowPrivateUrls);

      // Step 2: Presigned PUT to object storage (NO Authorization header, redirect=error).
      // Single-use streams NEVER retry once streaming has started; replayable factories & buffers retry transient 5xx/429/network.
      const isSingleUseStream = payload.mode === 'stream' && !payload.replayable;
      const maxPutAttempts = isSingleUseStream ? 1 : 3;
      await retryRead(
        async attempt => {
          if (attempt > 1) {
            await ctx.emitProgress({ phase: 'uploading', attempt }, options.onProgress);
          }
          const composed = composeRequestSignal(
            options.signal,
            options.timeoutMs ?? ctx.timeouts.upload,
            effectiveDeadline,
          );
          try {
            const putInit: RequestInit & { duplex?: 'half' } =
              payload.mode === 'binary'
                ? {
                    method: 'PUT',
                    headers: {
                      'Content-Type': mime,
                      'Content-Length': String(byteLength),
                    },
                    body: payload.bytes as unknown as BodyInit,
                    redirect: 'error',
                    signal: composed.signal,
                  }
                : {
                    method: 'PUT',
                    headers: {
                      'Content-Type': mime,
                      'Content-Length': String(byteLength),
                    },
                    body: payload.openStream() as unknown as BodyInit,
                    duplex: 'half',
                    redirect: 'error',
                    signal: composed.signal,
                  };
            const putResponse = await ctx.fetcher(safePutUrl.href, putInit);
            if (!putResponse.ok) {
              const parsed = await parseUpstreamError(putResponse);
              const code = parsed.code ?? `storage_http_${putResponse.status}`;
              throw new MediaSdkError(`Media upload storage PUT HTTP ${putResponse.status} (${code})`, {
                code,
                source: 'storage',
                status: putResponse.status,
                retryable: !isSingleUseStream && (putResponse.status === 429 || putResponse.status >= 500),
                nonRequeueable: isSingleUseStream,
                retryAfterMs: parsed.retryAfterMs,
              });
            }
            await putResponse.body?.cancel().catch(() => {});
          } catch (error) {
            if (isMediaSdkError(error)) {
              if (isSingleUseStream && !error.nonRequeueable) {
                throw new MediaSdkError(error.message, {
                  code: error.code,
                  source: error.source,
                  category: error.category,
                  status: error.status,
                  retryable: false,
                  nonRequeueable: true,
                  retryAfterMs: error.retryAfterMs,
                  requestId: error.requestId,
                  cause: error,
                });
              }
              throw error;
            }
            if (composed.didTimeout()) {
              throw new MediaSdkError('Media upload storage PUT timed out', {
                code: 'timeout',
                source: 'storage',
                retryable: !isSingleUseStream,
                nonRequeueable: isSingleUseStream,
                cause: error,
              });
            }
            if (options.signal?.aborted) {
              throw new MediaSdkError('Media upload aborted', {
                code: 'aborted',
                source: 'local',
                retryable: false,
                nonRequeueable: isSingleUseStream,
                cause: error,
              });
            }
            throw new MediaSdkError(
              error instanceof Error ? `Media upload storage PUT failed: ${error.message}` : 'Media upload storage PUT failed',
              {
                code: 'network_error',
                source: 'storage',
                retryable: !isSingleUseStream && isTransientTransportError(error),
                nonRequeueable: isSingleUseStream,
                cause: error,
              },
            );
          } finally {
            composed.cleanup();
          }
        },
        {
          maxAttempts: maxPutAttempts,
          signal: options.signal,
          deadlineAt: effectiveDeadline,
          verifyBeforeRetry: ctx.options.verifyBeforeRetry,
          onRetry: async attempt => {
            await ctx.emitProgress({ phase: 'reconnecting', attempt }, options.onProgress);
          },
        },
      );

      // Step 3: Commit — naturally state-idempotent in AMR (not backed by withMediaIdempotency);
      // still sends Idempotency-Key and retries transient transport drops or gateway 409 request_in_progress.
      const commitBase = options.commitIdempotencyKey
        ? validateIdempotencyKey(options.commitIdempotencyKey)
        : deriveChildIdempotencyKey(baseKey, '-c');
      const commitKey = keySuffix ? deriveChildIdempotencyKey(commitBase, keySuffix) : commitBase;
      let committed: { status?: unknown };
      try {
        committed = await retryIdempotentSubmit(
          async attempt => {
            if (attempt > 1) {
              await ctx.emitProgress({ phase: 'uploading', attempt }, options.onProgress);
            }
            const { data } = await ctx.apiJson<{ status?: unknown }>(
              `/uploads/${encodeURIComponent(assetId)}/commit`,
              {
                method: 'POST',
                headers: buildApiHeaders(commitKey),
                body: '{}',
                signal: options.signal,
                timeoutMs: options.timeoutMs ?? ctx.timeouts.request,
                deadlineAt: effectiveDeadline,
                auth: options.auth,
                workspaceId: options.workspaceId,
                scopeKey: options.scopeKey,
                maxResponseBytes: options.maxResponseBytes,
              },
            );
            return data;
          },
          {
            enabled: ctx.idempotentRetries,
            policy: ctx.submitRetryPolicy,
            signal: options.signal,
            deadlineAt: effectiveDeadline,
            verifyBeforeRetry: ctx.options.verifyBeforeRetry,
            onRetry: async attempt => {
              await ctx.emitProgress({ phase: 'reconnecting', attempt }, options.onProgress);
            },
          },
        );
      } catch (commitError) {
        if (isSingleUseStream && isMediaSdkError(commitError) && !commitError.nonRequeueable) {
          throw new MediaSdkError(commitError.message, {
            code: commitError.code,
            source: commitError.source,
            category: commitError.category,
            status: commitError.status,
            retryable: false,
            nonRequeueable: true,
            retryAfterMs: commitError.retryAfterMs,
            requestId: commitError.requestId,
            cause: commitError,
          });
        }
        throw commitError;
      }

      if (committed.status !== 'ready') {
        throw new MediaSdkError(`OpenDesign Media API upload commit returned status "${String(committed.status)}"`, {
          code: 'upload_commit_failed',
          source: 'api',
        });
      }

      return {
        assetId,
        mimeType: mime,
        bytes: byteLength,
        kind,
        ...(sha256 ? { sha256 } : {}),
      };
    };

    // Streaming upload fast path (zero full-file buffering!)
    if (normalized.mode === 'stream') {
      const streamKind = uploadKindForMime(normalized.mimeType);
      if (!streamKind) {
        throw new MediaSdkError(
          `Unsupported upload MIME type "${normalized.mimeType}". Supported: ${SUPPORTED_UPLOAD_MIME_TYPES.join(', ')}.`,
          {
            code: 'unsupported_media_type',
            source: 'local',
            status: 415,
          },
        );
      }
      assertWithinDeadline();
      const maxBytes = resolveUploadLimitBytes(ctx, streamKind);
      if (normalized.byteLength > maxBytes) {
        throw new MediaSdkError(
          `Upload payload (${normalized.byteLength} bytes) exceeds ${streamKind} limit (${maxBytes} bytes)`,
          {
            code: 'asset_too_large',
            source: 'local',
            status: 413,
          },
        );
      }
      return executeThreeStep(
        {
          mode: 'stream',
          byteLength: normalized.byteLength,
          replayable: normalized.replayable,
          openStream: normalized.openStream,
        },
        normalized.mimeType,
        streamKind,
        '',
        normalized.sha256,
      );
    }

    // Buffered binary upload path (supports magic-byte sniffing, prepareUpload, and HTTP 413 recovery)
    if (normalized.bytes.byteLength === 0) {
      throw new MediaSdkError('Cannot upload empty media payload (0 bytes)', {
        code: 'invalid_request',
        source: 'local',
      });
    }

    const explicitMime = normalized.mimeType?.trim().toLowerCase().split(';')[0]?.trim() || '';
    const isGenericMime = !explicitMime || explicitMime === 'application/octet-stream';
    const sniffedMime = detectUploadMime(normalized.bytes);
    const broadDetected = detectMediaType(normalized.bytes);
    const mimeType = isGenericMime ? (sniffedMime || '') : explicitMime;
    let kind = uploadKindForMime(mimeType);
    if (!kind) {
      const displayMime = mimeType || broadDetected?.mimeType || 'unknown';
      throw new MediaSdkError(
        `Unsupported upload MIME type "${displayMime}". Supported: ${SUPPORTED_UPLOAD_MIME_TYPES.join(', ')}.`,
        {
          code: 'unsupported_media_type',
          source: 'local',
          status: 415,
        },
      );
    }

    assertWithinDeadline();
    const maxBytes = resolveUploadLimitBytes(ctx, kind);

    let activeBytes = normalized.bytes;
    let activeMime = mimeType;
    let activeFilename = normalized.filename;
    let activeSha256 = normalized.sha256;

    if (ctx.options.prepareUpload) {
      const prepared = await ctx.options.prepareUpload({
        bytes: activeBytes,
        mimeType: activeMime,
        kind,
        filename: activeFilename,
        attempt: 1,
      });
      if (prepared.bytes !== activeBytes || prepared.mimeType !== activeMime) {
        activeSha256 = undefined;
      }
      activeBytes = prepared.bytes;
      activeMime = prepared.mimeType.trim().toLowerCase().split(';')[0]?.trim() || '';
      activeFilename = prepared.filename ?? activeFilename;
      const preparedKind = uploadKindForMime(activeMime);
      if (!preparedKind) {
        throw new MediaSdkError(
          `prepareUpload returned unsupported MIME type "${activeMime}". Supported: ${SUPPORTED_UPLOAD_MIME_TYPES.join(', ')}.`,
          {
            code: 'unsupported_media_type',
            source: 'local',
            status: 415,
          },
        );
      }
      kind = preparedKind;
    }

    if (activeBytes.byteLength > maxBytes) {
      throw new MediaSdkError(
        `Upload payload (${activeBytes.byteLength} bytes) exceeds ${kind} limit (${maxBytes} bytes)`,
        {
          code: 'asset_too_large',
          source: 'local',
          status: 413,
        },
      );
    }

    try {
      return await executeThreeStep(
        { mode: 'binary', bytes: activeBytes },
        activeMime,
        kind,
        '',
        activeSha256,
      );
    } catch (error) {
      // Single-shot recovery from pre-OPEND-5519 HTTP 413 `asset_too_large` when a prepareUpload hook is provided.
      const isApi413 =
        isMediaSdkError(error)
        && error.source === 'api'
        && (error.status === 413 || error.code === 'asset_too_large');
      const withinDeadline = effectiveDeadline === undefined || Date.now() < effectiveDeadline;
      if (isApi413 && withinDeadline && ctx.options.prepareUpload && kind === 'image' && activeBytes.byteLength > LEGACY_413_RECOVERY_BUDGET_BYTES) {
        const tightened = await ctx.options.prepareUpload({
          bytes: activeBytes,
          mimeType: activeMime,
          kind,
          filename: activeFilename,
          targetMaxBytes: LEGACY_413_RECOVERY_BUDGET_BYTES,
          attempt: 2,
        });
        const nextMime = tightened.mimeType.trim().toLowerCase().split(';')[0]?.trim() || '';
        const nextKind = uploadKindForMime(nextMime);
        if (!nextKind) {
          throw new MediaSdkError(
            `prepareUpload returned unsupported MIME type "${nextMime}". Supported: ${SUPPORTED_UPLOAD_MIME_TYPES.join(', ')}.`,
            {
              code: 'unsupported_media_type',
              source: 'local',
              status: 415,
            },
          );
        }
        if (tightened.bytes.byteLength < activeBytes.byteLength) {
          return executeThreeStep(
            { mode: 'binary', bytes: tightened.bytes },
            nextMime,
            nextKind,
            '-r1',
            undefined,
          );
        }
      }
      throw error;
    }
  };

  const resolveAssetId = async (
    input: MediaAssetInput,
    options: UploadOptions = {},
  ): Promise<string> => {
    if (isAssetIdRef(input)) {
      const id = input.assetId.trim();
      if (!SAFE_ASSET_ID_PATTERN.test(id)) {
        throw new MediaSdkError(`Invalid assetId "${input.assetId}"`, {
          code: 'invalid_request',
          source: 'local',
          invalidParam: 'asset_id',
        });
      }
      return id;
    }
    const uploaded = await upload(input, options);
    return uploaded.assetId;
  };

  return {
    upload,
    resolveAssetId,
  };
}

export type UploadsNamespace = ReturnType<typeof createUploadsNamespace>;
