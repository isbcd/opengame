import { GetObjectCommand } from '@aws-sdk/client-s3';
import { FilePathSource, Input, MATROSKA, MP4, QTFF, StreamSource, WEBM, type Source } from 'mediabunny';
import type { Pool } from 'pg';
import type { Storage } from '../../storage/index.ts';
import { download } from '../media/fetch.ts';
import { mediaConfig, withSandbox } from '../media/runtime.ts';

export async function videoDuration(source: Source) {
  const input = new Input({ formats: [MP4, QTFF, WEBM, MATROSKA], source });
  try {
    const track = await input.getPrimaryVideoTrack();
    const duration = await track?.getDurationFromMetadata({ skipLiveWait: true });
    return duration && duration > 0 && Number.isFinite(duration) ? duration : undefined;
  } finally {
    input.dispose();
  }
}

export type DurationReader = (workspace: string, project: string, asset: string) => Promise<number | undefined>;

// Read only project-owned files. Range reads avoid fetching an entire clip to price it.
export function durationReader(db: Pool, storage: Storage, env: NodeJS.ProcessEnv): DurationReader {
  return async (workspace, project, asset) => {
    const normalized = asset.replace(/\.(mp4|webm|mov)$/i, '');
    const { rows: [row] } = await db.query(
      `SELECT b.s3_key, b.size_bytes, a.remote_cdn_url FROM tv_project_assets a
       LEFT JOIN tv_workspace_blobs b ON b.workspace_id=a.workspace_id AND b.sha256=a.blob_sha256
       WHERE a.workspace_id=$1 AND a.project_id=$2 AND a.asset_id IN ($3,$4) LIMIT 1`,
      [workspace, project, asset, normalized],
    );
    if (row?.s3_key) {
      const abortSignal = AbortSignal.timeout(5000);
      let remaining = 8 * 1024 * 1024;
      return videoDuration(new StreamSource({
        getSize: () => Number(row.size_bytes),
        prefetchProfile: 'fileSystem',
        async read(start, end) {
          remaining -= end - start;
          if (remaining < 0) throw new Error('Metadata read budget exceeded');
          const { Body } = await storage.client.send(new GetObjectCommand({
            Bucket: env.S3_BUCKET, Key: row.s3_key, Range: `bytes=${start}-${end - 1}`,
          }), { abortSignal });
          if (!Body) throw new Error('Missing video data');
          return Body.transformToByteArray();
        },
      }));
    }
    if (!row?.remote_cdn_url) return;
    const config = mediaConfig(env);
    return withSandbox({ ...config, timeout: 5000 }, async sandbox => {
      const file = await download(sandbox, row.remote_cdn_url, 'clip', true);
      return videoDuration(new FilePathSource(file));
    });
  };
}
