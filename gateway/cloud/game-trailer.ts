import { createWriteStream } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { gameTrailerComposition, type GameTrailerRunner } from '../../game-projects.ts';
import type { GameCard } from '../../shared/game-contract.ts';
import type { AuthContext } from '../../src/contracts/auth.ts';
import type { GameMediaStore, GameTrailerStore, StoredGameTrailer } from '../../src/contracts/game-media.ts';
import type { StoragePort } from '../../src/contracts/storage.ts';
import { gameTrailerStagingPrefix } from '../../src/infra/storage.ts';
import type { ExportJobRecord, StartExportOptions } from '../../src/services/export-service.ts';
import type { CreateProjectInput } from '../../src/services/workspace-service.ts';
import { GAME_TRAILER_RECORDING_FILE, type GameTrailerRecording } from '../../src/workers/game-trailer-record.ts';

/** The state of a run's recording job on the render queue. */
export type TrailerRecordJobState = 'pending' | 'completed' | 'failed' | 'missing';

/** The api services a cloud trailer uses; the same ones the studio's project and export routes call (OPEND-6533). */
export type CloudTrailerServices = {
  storage: StoragePort;
  enqueueRecord(payload: { workspaceId: string; runId: string; gameId: string; mode: 'default' | 'playable_fail_close' }): Promise<void>;
  recordJobState(runId: string): Promise<TrailerRecordJobState>;
  createProject(ctx: AuthContext, input: CreateProjectInput): Promise<{ projectId: string }>;
  startExport(ctx: AuthContext, projectId: string, options: StartExportOptions): Promise<{ job: Pick<ExportJobRecord, 'id'> }>;
  getExport(ctx: AuthContext, jobId: string): Promise<Pick<ExportJobRecord, 'state' | 's3Key' | 'errorMessage'>>;
  /** The person's own identity for the trailer's project and export: an Agent acting for them, never above editor. */
  authContext(owner: { workspaceId: string; userId: string }): AuthContext;
  /** Where gsap and the other runtime files the trailer project loads are installed. */
  runtimeRoot: string;
};

/** The game fields the trailer composition shows, kept beside the staged game so any replica can compose it. */
type StagedCard = { publicId: string; mode: 'default' | 'playable_fail_close'; game: Pick<GameCard, 'title' | 'description' | 'controls' | 'genre' | 'multiplayer' | 'i18n' | 'orientation'> };
const CARD_FILE = 'card.json';
const MAX_STAGED_BYTES = 256 * 1024 * 1024;

async function filesUnder(dir: string, base = dir): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await filesUnder(full, base));
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

const mimeFor = (name: string) => ({ '.mp4': 'video/mp4', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' } as Record<string, string>)[path.extname(name).toLowerCase()] ?? 'application/octet-stream';

/**
 * Runs a person's game trailers in the cloud (OPEND-6533). The api stages the game revision in object storage and
 * queues its recording on `worker-render`, which has Chromium and FFmpeg but none of the person's credentials. Once
 * the clips are back, the api composes an editable Motion project, renders it with the cloud export, and keeps the
 * MP4 and clips in Shelf like any other trailer file. Each step starts when a status read finds its input ready, so
 * any replica moves a run on, and a run is alive while the job of its current step is.
 */
export function cloudTrailerRunner(options: {
  services: CloudTrailerServices;
  owner: { workspaceId: string; userId: string };
  trailers: GameTrailerStore;
  media: GameMediaStore;
}): GameTrailerRunner {
  const { services, owner, trailers, media } = options;
  const { storage } = services;
  const prefixOf = (runId: string) => gameTrailerStagingPrefix(owner.workspaceId, runId);
  const ctx = () => services.authContext(owner);
  const fail = async (gameId: string, job: StoredGameTrailer, error: string): Promise<StoredGameTrailer> => {
    const failed: StoredGameTrailer = { ...job, status: 'failed', error: error.slice(0, 2000), updatedAt: new Date().toISOString() };
    await trailers.save(gameId, failed);
    await storage.deletePrefix(prefixOf(job.runId)).catch(() => 0);
    return (await trailers.read(gameId)) ?? failed;
  };
  const save = async (gameId: string, job: StoredGameTrailer): Promise<StoredGameTrailer> => {
    // Saving a running record also renews it, so a run stays alive while its current step's job does.
    const next = { ...job, updatedAt: new Date().toISOString() };
    await trailers.save(gameId, next);
    return next;
  };
  const readJson = async <T>(key: string): Promise<T> => JSON.parse((await storage.getObjectBuffer(key, MAX_STAGED_BYTES)).toString('utf8')) as T;

  /** Builds the trailer's Motion project from the recording and starts its cloud export. */
  const compose = async (gameId: string, job: StoredGameTrailer): Promise<StoredGameTrailer> => {
    const prefix = prefixOf(job.runId);
    const [recording, card] = await Promise.all([
      readJson<GameTrailerRecording>(`${prefix}${GAME_TRAILER_RECORDING_FILE}`),
      readJson<StagedCard>(`${prefix}${CARD_FILE}`),
    ]);
    const clips = recording.clips.map((_, index) => `assets/gameplay-${index + 1}.mp4`);
    const { composition, files } = gameTrailerComposition(card.game, clips, recording.cover.path, { withAudio: recording.hasAudio, mode: card.mode });
    const title = composition.title.replace(/[\x00-\x1f]/g, ' ').slice(0, 100);
    const binary = async (projectPath: string, key: string) => ({ path: projectPath, data: await storage.getObjectBuffer(key, MAX_STAGED_BYTES), mimeType: mimeFor(projectPath), isText: false });
    const initialFiles: CreateProjectInput['initialFiles'] = [
      ...files.map(file => ({ path: file.path, content: file.content })),
      { path: 'hyperframes.json', content: JSON.stringify({ name: title, entry: 'index.html', width: composition.width, height: composition.height, fps: composition.fps, duration: composition.duration }, null, 2) + '\n' },
      { path: 'motion-project.json', content: JSON.stringify({ title, namingLanguage: 'zh-CN' }, null, 2) + '\n' },
      { path: 'assets/gsap.min.js', data: await readFile(path.join(services.runtimeRoot, 'node_modules/gsap/dist/gsap.min.js')), mimeType: 'text/javascript', isText: true },
      ...await Promise.all(recording.clips.map((clip, index) => binary(clips[index], `${prefix}${clip}`))),
      await binary(recording.cover.path, `${prefix}${recording.cover.name}`),
    ];
    // Both requests are idempotent by run, so two replicas that compose the same run get one project and one export.
    const { projectId } = await services.createProject(ctx(), { title, requestId: `trailer-${job.runId}`, initialFiles });
    const { job: exportJob } = await services.startExport(ctx(), projectId, {
      requestId: `trailer-${job.runId}`,
      compositionPath: 'index.html',
      outputName: 'trailer.mp4',
      format: 'mp4',
      phase1: true,
      expected: { width: composition.width, height: composition.height, fps: composition.fps, duration: composition.duration, audio: recording.hasAudio ? 'optional' : 'silent' },
    });
    return save(gameId, { ...job, status: 'rendering', progress: 0.7, projectId, exportJobId: exportJob.id });
  };

  /** Keeps the finished MP4 and the clips with the game's other trailer files, and forgets the staged copy. */
  const finish = async (gameId: string, job: StoredGameTrailer, s3Key: string): Promise<StoredGameTrailer> => {
    const prefix = prefixOf(job.runId);
    const [recording, card] = await Promise.all([
      readJson<GameTrailerRecording>(`${prefix}${GAME_TRAILER_RECORDING_FILE}`),
      readJson<StagedCard>(`${prefix}${CARD_FILE}`),
    ]);
    const dir = await mkdtemp(path.join(tmpdir(), 'opengame-trailer-'));
    try {
      const keep = async (name: string, key: string) => {
        const file = path.join(dir, path.basename(name));
        const object = await storage.getObjectStream(key);
        await pipeline(object.stream, createWriteStream(file));
        await media.keep(gameId, name, file, mimeFor(name));
      };
      for (const clip of recording.clips) await keep(clip, `${prefix}${clip}`);
      await keep('trailer/trailer.mp4', s3Key);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const ready = await save(gameId, {
      ...job,
      status: 'ready',
      progress: 1,
      clips: recording.clips.map(clip => `/api/games/${card.publicId}/play/${clip}`),
      videoUrl: `/api/games/${card.publicId}/play/trailer/trailer.mp4`,
      exportJobId: undefined,
    });
    // Earlier runs' clips are no longer shown; dropping them keeps the game's kept files within storage limits.
    await media.remove(gameId, name => name.startsWith('trailer/clips/') && !name.startsWith(`trailer/clips/${job.runId}-`)).catch(() => {});
    await storage.deletePrefix(prefix).catch(() => 0);
    return ready;
  };

  const advance = async (gameId: string, job: StoredGameTrailer): Promise<StoredGameTrailer> => {
    try {
      if (job.status === 'recording') {
        if (await services.recordJobState(job.runId) === 'pending') return save(gameId, job);
        // The worker moves the run on before its job ends; a run still recording now was left by it.
        const latest = (await trailers.read(gameId)) ?? job;
        if (latest.runId !== job.runId) return latest;
        if (latest.status !== 'recording') return advance(gameId, latest);
        return fail(gameId, job, 'Recording failed: the recording job stopped before it finished.');
      }
      if (job.status === 'composing') return compose(gameId, job);
      if (job.status === 'rendering' && job.exportJobId) {
        const exported = await services.getExport(ctx(), job.exportJobId);
        if (exported.state === 'completed' && exported.s3Key) return finish(gameId, job, exported.s3Key);
        if (exported.state === 'failed' || exported.state === 'cancelled' || exported.state === 'completed') {
          return fail(gameId, job, `Rendering failed: ${exported.errorMessage ?? exported.state}`);
        }
        return save(gameId, job);
      }
      return job;
    } catch (error) {
      const stage = job.status === 'recording' ? 'Recording' : job.status === 'composing' ? 'Composing' : 'Rendering';
      return fail(gameId, job, `${stage} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return {
    advance,
    async start(run) {
      const prefix = prefixOf(run.runId);
      try {
        await stage(run, prefix);
      } catch (error) {
        await storage.deletePrefix(prefix).catch(() => 0);
        throw error;
      }
    },
  };
  async function stage(run: Parameters<GameTrailerRunner['start']>[0], prefix: string) {
    for (const file of await filesUnder(run.gameDir)) {
      const bytes = await readFile(path.join(run.gameDir, ...file.split('/')));
      await storage.putObject(`${prefix}game/${file}`, bytes, mimeFor(file), bytes.byteLength);
    }
    const card: StagedCard = {
      publicId: run.publicId,
      mode: run.mode,
      game: { title: run.game.title, description: run.game.description, controls: run.game.controls, genre: run.game.genre, multiplayer: run.game.multiplayer, i18n: run.game.i18n, orientation: run.game.orientation },
    };
    const cardBytes = Buffer.from(JSON.stringify(card));
    await storage.putObject(`${prefix}${CARD_FILE}`, cardBytes, 'application/json', cardBytes.byteLength);
    await services.enqueueRecord({ workspaceId: owner.workspaceId, runId: run.runId, gameId: path.basename(run.gameDir), mode: run.mode });
  }
}
