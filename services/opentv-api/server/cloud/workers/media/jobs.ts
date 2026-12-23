import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { z } from 'zod';
import { downloadCode, downloadDiagnostic } from '../../adapt-errors.ts';
import { downloadAdaptSource } from './adapt-source.ts';
import { projectAssets } from './assets.ts';
import { claim, finish, publish, type Output } from './db.ts';
import { download } from './fetch.ts';
import { encodeWindow, readerWindows, extractFrames, probe, stitch } from './ffmpeg.ts';
import type { MediaObjects } from './objects.ts';
import { withSandbox, type MediaConfig } from './runtime.ts';
import { build, render, sculta } from './sculta.ts';

type AdaptStage = 'download' | 'probe' | 'frames' | 'encode' | 'read' | 'write' | 'publish';

export async function mapWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal,
  worker: (item: T, index: number, workerSignal: AbortSignal) => Promise<void>,
  onFail?: (error: unknown) => void,
): Promise<void> {
  if (!items.length) return;
  const width = Math.max(1, Math.min(limit, items.length));
  const localAbort = new AbortController();
  const workerSignal = AbortSignal.any([signal, localAbort.signal]);
  let cursor = 0;
  let hasError = false;
  let firstError: unknown;
  const runWorker = async () => {
    while (!hasError && cursor < items.length) {
      workerSignal.throwIfAborted();
      const index = cursor++;
      try {
        await worker(items[index], index, workerSignal);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
          localAbort.abort(error);
          onFail?.(error);
        }
        return;
      }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: width }, () => runWorker()));
  if (hasError) throw firstError;
  for (const outcome of settled) {
    if (outcome.status === 'rejected') throw outcome.reason;
  }
}

async function prepare<T>(sourceId: string, stage: AdaptStage, signal: AbortSignal, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    const code = stage === 'download' ? downloadCode(error, signal)
      : stage === 'read' || stage === 'write' || stage === 'publish' ? 'MEDIA_STORAGE_FAILED'
      : stage === 'frames' && error instanceof Error && error.message === 'VIDEO_RANGE_TOO_LONG' ? 'VIDEO_RANGE_TOO_LONG'
      : error instanceof Error && ['Invalid media', 'Unsupported source video', 'Invalid source range'].includes(error.message)
        ? 'INVALID_MEDIA' : 'MEDIA_PROCESSING_FAILED';
    // The queue source key is generated from the job UUID. Never log arbitrary IDs, URLs or tool output.
    const jobId = /^media-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.exec(sourceId)?.[1];
    const diagnostic = stage === 'download' ? downloadDiagnostic(error) : undefined;
    console.error('[opentv-adapt-media-failed]', { jobId, stage, code, ...diagnostic });
    throw new Error(diagnostic?.detail ? code + '|' + diagnostic.detail : code);
  }
}

const id = z.string().min(1).max(256);
const workspaceId = id.regex(/^[\w-]+$/);
const scope = { workspaceId, projectId: id, jobId: id };
const envelope = z.object({ workspaceId, projectId: id.optional(), jobId: id.optional() });
const cue = z.object({
  start: z.int().nonnegative(), end: z.int().positive(), text: z.string().max(4096),
}).refine(c => c.end > c.start);

// Queue inputs refer only to workspace assets. Cue times are in milliseconds.
const schema = z.discriminatedUnion('kind', [
  z.object({ ...scope, kind: z.literal('probe'), assetId: id }),
  z.object({ ...scope, kind: z.enum(['stitch', 'export']),
    adaptFilm: z.boolean().optional(),
    writeToCanvas: z.boolean().optional(),
    canvasId: id.optional(),
    nodeId: id.optional(),
    runId: id.optional(),
    orderSeq: id.optional(),
    clips: z.array(id).min(1), audio: z.array(id).max(16).default([]), subtitles: z.array(cue).max(5000).default([]) }),
  build.extend(scope),
  render.extend(scope),
  z.object({ kind: z.literal('adapt_analyze'), readVideo: z.boolean().optional(), workspaceId,
    startSec: z.number().nonnegative().optional(), endSec: z.number().positive().optional(), sourceId: id,
    jobId: id.optional(), projectId: id.optional(),
    videoUrl: z.string().min(1).max(8192).optional(), blobSha256: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
]);
export type MediaJob = z.input<typeof schema>;

export async function processMedia(db: Pool, store: MediaObjects, config: MediaConfig, input: MediaJob,
  retry = false, fetchFile = download) {
  const { workspaceId: ws, projectId, jobId } = envelope.parse(input);
  if (!!projectId !== !!jobId) throw new Error('Incomplete project job');
  const stitchMeta = input.kind === 'stitch' || input.kind === 'export'
    ? { orderSeq: input.orderSeq, runId: input.runId, writeToCanvas: input.writeToCanvas }
    : {};
  const binding = projectId && jobId ? { workspaceId: ws, projectId, jobId, ...stitchMeta } : undefined;
  if (binding) await claim(db, binding);
  try {
    const job = schema.parse(input);
    return await withSandbox(config, async s => {
      const outputs: Record<string, Output> = {};
      async function output(name: string, file: string, contentType: string) {
        const put = () => store.put(s, ws, file, contentType);
        const ref = job.kind === 'adapt_analyze' ? await prepare(job.sourceId, 'write', s.signal, put) : await put();
        outputs[name] = binding ? { ...ref, assetId: randomUUID() } : ref;
      }
      let metadata;
      if (job.kind === 'adapt_analyze') {
        if (!!job.videoUrl === !!job.blobSha256) throw new Error('Expected one Adapt source');
        const stage = <T>(name: AdaptStage, work: () => Promise<T>) => prepare(job.sourceId, name, s.signal, work);
        const { blobSha256, videoUrl } = job;
        const file = blobSha256 ? await stage('read', async () => {
          const source = await db.query('SELECT size_bytes FROM tv_workspace_blobs WHERE workspace_id = $1 AND sha256 = $2',
            [ws, blobSha256]);
          if (!source.rowCount) throw new Error('Unknown Adapt source');
          return store.get(s, ws, blobSha256, 'source');
        }) : await stage('download', () => downloadAdaptSource(s, videoUrl!, fetchFile));
        const info = await stage('probe', () => probe(s, file));
        metadata = info;
        const offset = job.startSec ?? 0;
        const until = Math.min(job.endSec ?? info.duration, info.duration);
        const { sheet, frames } = await stage('frames', async () => {
          if (offset >= until) throw new Error('Invalid source range');
          return extractFrames(s, file, info, offset, until, job.readVideo);
        });
        if (job.readVideo) {
          for (const [i, { start, end }] of readerWindows(until - offset).entries()) {
            const clip = await stage('encode', async () => {
              const fileName = await encodeWindow(s, file, offset + start, offset + end);
              if ((await stat(fileName)).size > 6 * 1024 ** 2) throw new Error('Reader clip too large');
              return fileName;
            });
            await output('reader-' + i + '.mp4', clip, 'video/mp4');
          }
        }
        const type = metadata.format.startsWith('matroska') ? 'video/webm' : 'video/mp4';
        if (!job.blobSha256) await output('source', file, type);
        else outputs.source = { blobSha256: job.blobSha256, contentType: type, sizeBytes: (await stat(file)).size };
        await output('contact.jpg', sheet, 'image/jpeg');
        for (const frame of frames) await output(frame, join(s.dir, frame), 'image/jpeg');
      } else {
        if (!binding) throw new Error('Missing project job');
        const asset = projectAssets(s, db, store, binding, fetchFile);
        if (job.kind === 'probe') {
          metadata = await probe(s, await asset(job.assetId));
        } else if (job.kind === 'sculta-build' || job.kind === 'sculta-render') {
          const paired = job.kind === 'sculta-render' ? await asset(job.scriptAssetId, true) : undefined;
          const model = await sculta(s, job, paired);
          if (job.kind === 'sculta-build') {
            await output('glb', model.glb, 'model/gltf-binary');
            await output('script', model.script, 'text/plain');
          }
          for (const { angle, file } of model.previews) await output(angle, file, 'image/png');
        } else {
          if (job.clips.length > config.maxClips) throw new Error('Too many clips');
          const prepConcurrency = config.stitchPrepConcurrency;
          const uniqueAssetIds = [...new Set([...job.clips, ...job.audio])];
          const resolvedFiles = new Map<string, string>();
          // Download inputs in a bounded concurrent pass before probing so scratch accounting stays consistent.
          await mapWithConcurrency(
            uniqueAssetIds,
            prepConcurrency,
            s.signal,
            async id => {
              resolvedFiles.set(id, await asset(id));
            },
            err => s.cancel?.(err),
          );
          const clipFiles = job.clips.map(id => resolvedFiles.get(id)!);
          const audio = job.audio.map(id => resolvedFiles.get(id)!);
          const uniqueClipFiles = [...new Set(clipFiles)];
          const probedFiles = new Map<string, Awaited<ReturnType<typeof probe>>>();
          await mapWithConcurrency(
            uniqueClipFiles,
            prepConcurrency,
            s.signal,
            async file => {
              probedFiles.set(file, await probe(s, file));
            },
            err => s.cancel?.(err),
          );
          const clips = clipFiles.map(file => ({ file, info: probedFiles.get(file)! }));
          const result = await stitch(s, clips, audio, job.subtitles);
          metadata = result.info;
          await output('video', result.file, 'video/mp4');
          // Make the film addressable after BullMQ expires its result.
          if (job.kind === 'stitch' && (job.adaptFilm || job.writeToCanvas)) outputs.video.assetId = job.jobId;
          await output('cover', result.cover, 'image/jpeg');
        }
      }
      s.signal.throwIfAborted();
      const sourceId = job.kind === 'adapt_analyze' ? job.sourceId : undefined;
      const save = () => publish(db, ws, outputs, binding, sourceId);
      const updatedCanvas = sourceId ? await prepare(sourceId, 'publish', s.signal, save) : await save();
      // Migration 0003 stores status only. BullMQ carries the result manifest to consumers.
      return { workspaceId: ws, jobId, sourceId, outputs, metadata, ...(updatedCanvas ? { updatedCanvas } : {}) };
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Media processing failed';
    if (binding) await finish(db, binding, retry ? 'queued' : 'failed', { code: 'MEDIA_STITCH_FAILED', message });
    throw error;
  }
}
