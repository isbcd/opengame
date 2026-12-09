import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import type { AssetReadContent, AssetReadResult, AssetVersion, LibraryAsset } from '../../shared/asset-library.ts';
import { CloudError } from '../contracts/errors.ts';
import type { ExtractAssetReadJobResult } from '../contracts/jobs.ts';
import type { StoragePort } from '../contracts/storage.ts';
import type { QueueService } from '../infra/queues.ts';

/** How long an MCP read waits for worker-media to decode its previews. */
export const ASSET_READ_WAIT_MS = 60_000;
const MAX_VIDEO_FRAMES = 4;
const MAX_PREVIEW_BYTES = 4 * 1024 * 1024;

export type AssetReadPreviewDeps = {
  queues: Pick<QueueService, 'enqueueMediaIngest' | 'waitForMediaIngestJob'>;
  storage: Pick<StoragePort, 'getObjectBuffer'>;
  waitMs?: number;
};

type ReadArgs = { timestamps?: unknown; start?: unknown; duration?: unknown };

/** The same argument rules as the local read in `gateway/asset-read.ts`, checked before any job is queued. */
export function assetReadSelection(asset: LibraryAsset, version: AssetVersion, args: ReadArgs): {
  timestamps?: number[]; start?: number; duration?: number;
} {
  const known = (time: number) => version.duration === undefined || time < version.duration;
  let timestamps: number[] | undefined;
  if (args.timestamps !== undefined) {
    const list = args.timestamps;
    if (
      asset.modality !== 'video'
      || !Array.isArray(list)
      || !list.length
      || list.length > MAX_VIDEO_FRAMES
      || list.some(time => typeof time !== 'number' || !Number.isFinite(time) || time < 0 || !known(time))
    ) {
      throw new CloudError('INVALID_ARGUMENT', `timestamps must select 1–${MAX_VIDEO_FRAMES} available video frames`, { status: 400, applied: false });
    }
    timestamps = list as number[];
  }
  if ((args.start !== undefined || args.duration !== undefined) && asset.modality !== 'audio') {
    throw new CloudError('INVALID_ARGUMENT', 'start and duration are audio-only', { status: 400, applied: false });
  }
  if (asset.modality !== 'audio') return timestamps ? { timestamps } : {};
  const start = args.start ?? 0, duration = args.duration ?? 10;
  if (
    typeof start !== 'number' || !Number.isFinite(start) || start < 0 || !known(start)
    || typeof duration !== 'number' || !Number.isFinite(duration) || duration < 0.1 || duration > 15
  ) {
    throw new CloudError('INVALID_ARGUMENT', 'audio start must be available and duration must be 0.1–15 seconds', { status: 400, applied: false });
  }
  return { start, duration };
}

/**
 * Cloud `action=read`: worker-media decodes bounded previews of one pinned version (the api has no FFmpeg),
 * and the api returns them as image/audio content so an Agent sees the requested frames or clip.
 */
export async function readAssetPreviews(
  deps: AssetReadPreviewDeps,
  workspaceId: string,
  asset: LibraryAsset,
  version: AssetVersion,
  args: ReadArgs,
): Promise<AssetReadResult> {
  const selection = assetReadSelection(asset, version, args);
  const job = await deps.queues.enqueueMediaIngest('extract_asset_read', {
    jobId: randomUUID(), workspaceId, assetId: asset.id, versionId: version.id, ...selection,
  }, { attempts: 1 });
  const waitMs = deps.waitMs ?? ASSET_READ_WAIT_MS;
  let timer: NodeJS.Timeout | undefined;
  let result: ExtractAssetReadJobResult;
  try {
    result = await Promise.race([
      deps.queues.waitForMediaIngestJob<ExtractAssetReadJobResult>(job as Job, waitMs + 1_000),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CloudError('SERVICE_UNAVAILABLE',
          `Asset preview did not finish within ${waitMs / 1000} s; read again later.`, { status: 503, applied: false })), waitMs);
      }),
    ]);
  } catch (error) {
    if (error instanceof CloudError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    // Decode and size failures come from the media itself; anything else is the worker or storage.
    if (/could not be decoded|exceeds byte cap/.test(reason)) {
      throw new CloudError('INVALID_ARGUMENT', `Asset preview failed: ${reason}`, { status: 400, applied: false });
    }
    throw new CloudError('SERVICE_UNAVAILABLE', 'Asset preview is unavailable; read again later.', { status: 503, applied: false, cause: error });
  } finally {
    clearTimeout(timer);
  }

  const content: AssetReadContent[] = [];
  const previews: AssetReadResult['previews'] = [];
  for (const { key, ...preview } of result.previews) {
    const audio = asset.modality === 'audio';
    const data = await deps.storage.getObjectBuffer(key, MAX_PREVIEW_BYTES);
    previews.push(preview);
    content.push({
      type: 'text',
      text: `${asset.id}/${version.id}: ${audio
        ? `audio from ${preview.start ?? 0}s (${preview.duration ?? 0}s); playback/listening depends on host support`
        : asset.modality === 'video'
          ? `video frame requested at ${preview.timestamp ?? 0}s (codec seeking may quantize the frame)`
          : 'image preview'}`,
    }, { type: audio ? 'audio' : 'image', mimeType: preview.mimeType, data: data.toString('base64') });
  }
  return { assetId: asset.id, versionId: version.id, modality: asset.modality, version, previews, content };
}
