/**
 * Unified ADR 0005 three-step upload engine supporting Images (<=30 MiB), Audios (<=15 MiB), and Videos (<=200 MiB).
 *
 * Key production invariants preserved from OpenGame:
 *   1. Magic-byte MIME sniffing when mimeType is omitted.
 *   2. Never auto-retry `POST /api/v1/media/uploads` (allocates a fresh asset_id every call).
 *   3. Presigned storage `PUT` sends NO `Authorization` header, sets `redirect: 'error'`, retries transient 5xx/429/network only (never 4xx).
 *   4. `POST /api/v1/media/uploads/:assetId/commit` enforces `Idempotency-Key` + safe recovery on 409 `request_in_progress`.
 *   5. Optional `prepareUpload` hook supports alpha-preserving compression AND single-shot HTTP 413 `asset_too_large` recovery.
 */

import { MediaSdkError, isMediaSdkError, parseUpstreamError } from './errors.ts';
import {
  assertSafeDownloadUrl,
  composeRequestSignal,
  createIdempotencyKey,
  isTransientTransportError,
  retryIdempotentSubmit,
  retryRead,
  validateIdempotencyKey,
  type ResolvedClientContext,
} from './http.ts';
import {
  AMR_DEFAULT_UPLOAD_LIMITS,
  detectUploadMime,
  uploadKindForMime,
} from './media-type.ts';
import type {
  BinaryUploadSource,
  MediaAssetInput,
  UploadMediaKind,
  UploadOptions,
  UploadedAsset,
} from './types.ts';

const SAFE_ASSET_ID_PATTERN = /^[a-zA-Z0-9_-]{1,180}$/;
const LEGACY_413_RECOVERY_BUDGET_BYTES = 2 * 1024 * 1024;

function isAssetIdRef(input: MediaAssetInput): input is { readonly assetId: string } {
  return (
    Boolean(input)
    && typeof input === 'object'
    && 'assetId' in input
    && typeof (input as { assetId?: unknown }).assetId === 'string'
  );
}

async function normalizeBinaryInput(
  source: BinaryUploadSource,
  options?: UploadOptions,
): Promise<{ bytes: Uint8Array; mimeType?: string; filename?: string }> {
  if (source instanceof Uint8Array) {
    return { bytes: source, mimeType: options?.mimeType, filename: options?.filename };
  }
  if (source instanceof ArrayBuffer) {
    return { bytes: new Uint8Array(source), mimeType: options?.mimeType, filename: options?.filename };
  }
  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    const bytes = new Uint8Array(await source.arrayBuffer());
    const blobMime = source.type?.trim() || undefined;
    const maybeName = (source as unknown as { name?: unknown }).name;
    const blobName = typeof maybeName === 'string' && maybeName ? maybeName : undefined;
    return {
      bytes,
      mimeType: options?.mimeType ?? blobMime,
      filename: options?.filename ?? blobName,
    };
  }
  if (source && typeof source === 'object' && 'bytes' in source) {
    const record = source as { readonly bytes: unknown; readonly mimeType?: string; readonly filename?: string };
    if (record.bytes instanceof Uint8Array || record.bytes instanceof ArrayBuffer) {
      const rawBytes = record.bytes instanceof Uint8Array ? record.bytes : new Uint8Array(record.bytes);
      return {
        bytes: rawBytes,
        mimeType: options?.mimeType ?? record.mimeType,
        filename: options?.filename ?? record.filename,
      };
    }
  }
  throw new MediaSdkError('Unsupported upload input; expected Uint8Array, ArrayBuffer, Blob, or { bytes }', {
    code: 'invalid_request',
    source: 'local',
  });
}

function resolveUploadLimitBytes(ctx: ResolvedClientContext, kind: UploadMediaKind): number {
  const override = ctx.options.maxUploadBytes?.[kind];
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  return AMR_DEFAULT_UPLOAD_LIMITS[kind];
}

export function createUploadsNamespace(ctx: ResolvedClientContext) {
  const upload = async (source: BinaryUploadSource, options: UploadOptions = {}): Promise<UploadedAsset> => {
    const normalized = await normalizeBinaryInput(source, options);
    if (normalized.bytes.byteLength === 0) {
      throw new MediaSdkError('Cannot upload empty media payload (0 bytes)', {
        code: 'invalid_request',
        source: 'local',
      });
    }

    const sniffedMime = detectUploadMime(normalized.bytes);
    let mimeType = (normalized.mimeType?.trim().toLowerCase().split(';')[0]?.trim() || sniffedMime || '');
    let kind = uploadKindForMime(mimeType);
    if (!kind && sniffedMime) {
      mimeType = sniffedMime;
      kind = uploadKindForMime(mimeType);
    }
    if (!kind) {
      throw new MediaSdkError(
        `Unsupported upload MIME type "${mimeType || 'unknown'}". Supported: image/png, image/jpeg, image/webp, image/gif, image/bmp, image/tiff, image/heic, image/heif, audio/wav, audio/mpeg, video/mp4, video/quicktime.`,
        {
          code: 'unsupported_media_type',
          source: 'local',
          status: 415,
        },
      );
    }

    const baseKey = options.idempotencyKey
      ? validateIdempotencyKey(options.idempotencyKey)
      : createIdempotencyKey('upl');
    const maxBytes = resolveUploadLimitBytes(ctx, kind);

    let activeBytes = normalized.bytes;
    let activeMime = mimeType;
    let activeFilename = normalized.filename;

    if (ctx.options.prepareUpload) {
      const prepared = await ctx.options.prepareUpload({
        bytes: activeBytes,
        mimeType: activeMime,
        kind,
        filename: activeFilename,
        attempt: 1,
      });
      activeBytes = prepared.bytes;
      activeMime = prepared.mimeType.trim().toLowerCase();
      activeFilename = prepared.filename ?? activeFilename;
      const preparedKind = uploadKindForMime(activeMime);
      if (!preparedKind) {
        throw new MediaSdkError(`prepareUpload returned unsupported MIME type "${activeMime}"`, {
          code: 'unsupported_media_type',
          source: 'local',
          status: 415,
        });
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

    const executeThreeStep = async (
      bytes: Uint8Array,
      mime: string,
      keySuffix: string,
    ): Promise<UploadedAsset> => {
      await ctx.emitProgress({ phase: 'uploading' }, options.onProgress);

      // Step 1: Presign — NEVER auto-retried because AMR allocates a new asset_id per POST /uploads.
      const createKey = `${baseKey}${keySuffix}`.slice(0, 128);
      const { data: created } = await ctx.apiJson<{
        asset_id?: unknown;
        upload_url?: unknown;
        upload_expires_in_seconds?: unknown;
      }>('/uploads', {
        method: 'POST',
        headers: { 'Idempotency-Key': createKey },
        body: JSON.stringify({ size_bytes: bytes.byteLength, mime_type: mime }),
        signal: options.signal,
        timeoutMs: ctx.timeouts.request,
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

      // Step 2: Presigned PUT to object storage (NO Authorization header, redirect=error, retry transient 5xx/429/network only).
      await retryRead(
        async attempt => {
          if (attempt > 1) {
            await ctx.emitProgress({ phase: 'uploading', attempt }, options.onProgress);
          }
          const composed = composeRequestSignal(options.signal, ctx.timeouts.upload);
          try {
            const putResponse = await ctx.fetcher(safePutUrl.href, {
              method: 'PUT',
              headers: {
                'Content-Type': mime,
                'Content-Length': String(bytes.byteLength),
              },
              body: bytes as unknown as BodyInit,
              redirect: 'error',
              signal: composed.signal,
            });
            if (!putResponse.ok) {
              const parsed = await parseUpstreamError(putResponse);
              const code = parsed.code ?? `storage_http_${putResponse.status}`;
              throw new MediaSdkError(`Media upload storage PUT HTTP ${putResponse.status} (${code})`, {
                code,
                source: 'storage',
                status: putResponse.status,
                retryable: putResponse.status === 429 || putResponse.status >= 500,
                retryAfterMs: parsed.retryAfterMs,
              });
            }
            await putResponse.body?.cancel().catch(() => {});
          } catch (error) {
            if (isMediaSdkError(error)) throw error;
            if (composed.didTimeout()) {
              throw new MediaSdkError('Media upload storage PUT timed out', {
                code: 'timeout',
                source: 'storage',
                retryable: true,
                cause: error,
              });
            }
            if (options.signal?.aborted) {
              throw new MediaSdkError('Media upload aborted', {
                code: 'aborted',
                source: 'local',
                retryable: false,
                cause: error,
              });
            }
            throw new MediaSdkError(
              error instanceof Error ? `Media upload storage PUT failed: ${error.message}` : 'Media upload storage PUT failed',
              {
                code: 'network_error',
                source: 'storage',
                retryable: isTransientTransportError(error),
                cause: error,
              },
            );
          } finally {
            composed.cleanup();
          }
        },
        {
          maxAttempts: 3,
          signal: options.signal,
          verifyBeforeRetry: ctx.options.verifyBeforeRetry,
          onRetry: async attempt => {
            await ctx.emitProgress({ phase: 'reconnecting', attempt }, options.onProgress);
          },
        },
      );

      // Step 3: Commit — idempotent with safe recovery on 409 request_in_progress.
      const commitBase = options.commitIdempotencyKey
        ? validateIdempotencyKey(options.commitIdempotencyKey)
        : `${baseKey}-c`;
      const commitKey = `${commitBase}${keySuffix}`.slice(0, 128);
      const committed = await retryIdempotentSubmit(
        async attempt => {
          if (attempt > 1) {
            await ctx.emitProgress({ phase: 'uploading', attempt }, options.onProgress);
          }
          const { data } = await ctx.apiJson<{ status?: unknown }>(
            `/uploads/${encodeURIComponent(assetId)}/commit`,
            {
              method: 'POST',
              headers: { 'Idempotency-Key': commitKey },
              body: '{}',
              signal: options.signal,
              timeoutMs: ctx.timeouts.request,
            },
          );
          return data;
        },
        {
          enabled: ctx.idempotentRetries,
          signal: options.signal,
          verifyBeforeRetry: ctx.options.verifyBeforeRetry,
          onRetry: async attempt => {
            await ctx.emitProgress({ phase: 'reconnecting', attempt }, options.onProgress);
          },
        },
      );

      if (committed.status !== 'ready') {
        throw new MediaSdkError(`OpenDesign Media API upload commit returned status "${String(committed.status)}"`, {
          code: 'upload_commit_failed',
          source: 'api',
        });
      }

      return {
        assetId,
        mimeType: mime,
        bytes: bytes.byteLength,
        kind,
      };
    };

    try {
      return await executeThreeStep(activeBytes, activeMime, '');
    } catch (error) {
      // Single-shot recovery from pre-OPEND-5519 HTTP 413 `asset_too_large` when a prepareUpload hook is provided.
      const isApi413 =
        isMediaSdkError(error)
        && error.source === 'api'
        && (error.status === 413 || error.code === 'asset_too_large');
      if (isApi413 && ctx.options.prepareUpload && kind === 'image' && activeBytes.byteLength > LEGACY_413_RECOVERY_BUDGET_BYTES) {
        const tightened = await ctx.options.prepareUpload({
          bytes: activeBytes,
          mimeType: activeMime,
          kind,
          filename: activeFilename,
          targetMaxBytes: LEGACY_413_RECOVERY_BUDGET_BYTES,
          attempt: 2,
        });
        const nextMime = tightened.mimeType.trim().toLowerCase();
        if (tightened.bytes.byteLength < activeBytes.byteLength) {
          return executeThreeStep(tightened.bytes, nextMime, '-r1');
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
