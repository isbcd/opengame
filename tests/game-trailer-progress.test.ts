// Trailer progress per recorded clip, and what deleting a game reports about the trailer it cancelled.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GameProjects } from '../game-projects.ts';
import type { GameBrief, GameCard, GameTrailer } from '../shared/game-contract.ts';
import type { GameMediaStore, GameTrailerStore, StoredGameTrailer } from '../src/contracts/game-media.ts';

const brief: GameBrief = { prompt: 'A small space racer', genre: 'racing', style: 'pixel', setting: 'space', multiplayer: false };

/** Records three fixture clips and renders a fixture MP4 instead of driving Chromium and FFmpeg. */
class StubTrailerProjects extends GameProjects {
  protected override async recordTrailer(_id: string, root: string, runId: string, onClip: (clips: string[]) => Promise<void>) {
    const clips: string[] = [];
    await mkdir(path.join(root, 'trailer/clips'), { recursive: true });
    for (let index = 1; index <= 3; index++) {
      const file = `trailer/clips/${runId}-${index}.mp4`;
      await writeFile(path.join(root, file), 'test-only clip bytes');
      clips.push(file);
      await onClip([...clips]);
    }
    return { clips, hasAudio: false };
  }
  protected override async composeTrailer(_game: GameCard, _root: string, _clips: string[], onProject: (id: string) => Promise<void>) {
    const projectId = '11111111-1111-4111-8111-111111111111';
    await onProject(projectId);
    return projectId;
  }
  protected override async renderTrailer() {
    const file = path.join(path.dirname(this.root), 'fixture-export.mp4');
    await writeFile(file, 'test-only rendered bytes');
    return file;
  }
}

/** Trailer and media stores kept in memory, as PostgreSQL and Shelf keep them in the cloud; `saved` keeps each write. */
function memoryStores() {
  const trailers = new Map<string, StoredGameTrailer>();
  const media = new Map<string, Buffer>();
  const saved: StoredGameTrailer[] = [];
  const trailerStore: GameTrailerStore = {
    read: async gameId => trailers.get(gameId) ?? null,
    begin: async (gameId, trailer) => { trailers.set(gameId, trailer); saved.push(trailer); return trailer; },
    save: async (gameId, trailer) => { trailers.set(gameId, trailer); saved.push(trailer); },
    replace: async (gameId, expected, next) => {
      const current = trailers.get(gameId);
      if (current?.runId !== expected.runId || current.updatedAt !== expected.updatedAt) return false;
      trailers.set(gameId, next);
      return true;
    },
    ownerAlive: async () => true,
    keepAlive: () => () => {},
    remove: async gameId => { trailers.delete(gameId); },
  };
  const mediaStore: GameMediaStore = {
    keep: async (gameId, name, file) => { media.set(`${gameId}/${name}`, await readFile(file)); },
    read: async (gameId, name) => media.get(`${gameId}/${name}`) ?? null,
    remove: async gameId => { for (const key of media.keys()) if (key.startsWith(`${gameId}/`)) media.delete(key); },
  };
  return { trailers, saved, trailerStore, mediaStore };
}

async function waitTrailer(service: GameProjects, id: string): Promise<GameTrailer> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const job = await service.trailer(id);
    if (job.status === 'ready' || job.status === 'failed') return job;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Trailer fixture did not reach a terminal state');
}

test('a running trailer reports each recorded clip, and deleting its game reports the trailer the store cancelled', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'openmotion-trailer-progress-'));
  try {
    const stores = memoryStores();
    const service = new StubTrailerProjects(workspace, path.join(workspace, 'templates'));
    service.setTrailerStore(stores.trailerStore);
    service.setMediaStore(stores.mediaStore);
    const { game } = await service.create(brief);
    await service.status(game.id, 'ready');

    const start = await service.startTrailer(game.id);
    assert.deepEqual([start.progress, start.recordedClips, start.totalClips], [0, 0, 3], 'a run starts with its planned clips');
    assert.equal(typeof start.stepStartedAt, 'string');
    assert.equal((await waitTrailer(service, game.id)).status, 'ready');
    const recording = stores.saved.filter(job => job.status === 'recording' && job.recordedClips);
    assert.deepEqual(recording.map(job => [job.progress, job.recordedClips, job.totalClips]), [[0.1, 1, 3], [0.2, 2, 3], [0.3, 3, 3]],
      'progress moves on with each clip');
    const steps = stores.saved.map(job => Date.parse(job.stepStartedAt!));
    assert.ok(steps.every((at, index) => index === 0 || at >= steps[index - 1]), 'each step starts after the one before');
    assert.equal(stores.saved.find(job => job.status === 'composing')?.recordedClips, 3);

    // A store that kept the running trailer as cancelled has the deletion report it; nothing is reported otherwise.
    stores.trailerStore.remove = async gameId => { stores.trailers.delete(gameId); return { status: 'cancelled', stage: 'recording' }; };
    assert.deepEqual(await service.delete(game.id), { deleted: true, id: game.id, cancelledTrailer: { status: 'cancelled', stage: 'recording' } });
    const plain = new GameProjects(workspace, path.join(workspace, 'templates'));
    const other = await plain.create(brief);
    assert.deepEqual(await plain.delete(other.game.id), { deleted: true, id: other.game.id }, 'the response is unchanged without a cancelled trailer');
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
