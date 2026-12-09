// Cloud game trailers (OPEND-6533): the api stages, composes and renders them; worker-render records them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { cloudTrailerRunner, type CloudTrailerServices, type TrailerRecordJobState } from '../gateway/cloud/game-trailer.ts';
import type { GameMediaStore, GameTrailerStore, StoredGameTrailer } from '../src/contracts/game-media.ts';
import type { StoragePort } from '../src/contracts/storage.ts';
import { gameTrailerStagingPrefix } from '../src/infra/storage.ts';

const runtimeRoot = path.resolve(import.meta.dirname, '..');
const owner = { workspaceId: randomUUID(), userId: randomUUID() };
const GAME = 'pop-balloons';

function fakeStorage() {
  const objects = new Map<string, Buffer>();
  const storage = {
    async putObject(key: string, body: Buffer) { objects.set(key, Buffer.from(body)); },
    async getObjectBuffer(key: string) {
      const body = objects.get(key);
      if (!body) throw new Error(`missing ${key}`);
      return body;
    },
    async getObjectStream(key: string) { return { stream: Readable.from([await storage.getObjectBuffer(key)]) }; },
    async listKeys(prefix: string) { return [...objects.keys()].filter(key => key.startsWith(prefix)); },
    async deletePrefix(prefix: string) {
      let removed = 0;
      for (const key of [...objects.keys()]) if (key.startsWith(prefix)) { objects.delete(key); removed += 1; }
      return removed;
    },
  };
  return { objects, storage: storage as unknown as StoragePort };
}

/** The PostgreSQL store's contract: a run is saved only while it is running. */
function fakeTrailers(): GameTrailerStore & { current?: StoredGameTrailer } {
  const store: GameTrailerStore & { current?: StoredGameTrailer } = {
    async read() { return store.current ?? null; },
    async begin(_gameId, trailer) { store.current = trailer; return trailer; },
    async save(_gameId, trailer) {
      if (store.current?.runId === trailer.runId && ['recording', 'composing', 'rendering'].includes(store.current.status)) store.current = trailer;
    },
    async ownerAlive() { return true; },
    keepAlive() { return () => {}; },
    async remove() { store.current = undefined; },
  };
  return store;
}

function fakeMedia() {
  const kept = new Map<string, Buffer>();
  const media: GameMediaStore = {
    async keep(_gameId, name, file) { kept.set(name, await readFile(file)); },
    async read(_gameId, name) { return kept.get(name) ?? null; },
    async remove(_gameId, which) { for (const name of [...kept.keys()]) if (!which || which(name)) kept.delete(name); },
  };
  return { kept, media };
}

function setup(overrides: Partial<CloudTrailerServices> = {}) {
  const { objects, storage } = fakeStorage();
  const trailers = fakeTrailers();
  const { kept, media } = fakeMedia();
  const calls: Record<string, unknown[]> = { enqueue: [], createProject: [], startExport: [] };
  let recordState: TrailerRecordJobState = 'pending';
  let exportState: { state: string; s3Key?: string; errorMessage?: string | null } = { state: 'running' };
  const services: CloudTrailerServices = {
    storage,
    runtimeRoot,
    async enqueueRecord(payload) { calls.enqueue.push(payload); },
    async recordJobState() { return recordState; },
    async createProject(ctx, input) { calls.createProject.push({ ctx, input }); return { projectId: 'project-1' }; },
    async startExport(ctx, projectId, options) { calls.startExport.push({ ctx, projectId, options }); return { job: { id: 'export-1' } }; },
    async getExport() { return exportState as never; },
    authContext: o => ({ workspaceId: o.workspaceId, userId: o.userId, role: 'editor', scopes: ['projects:write', 'exports:write'], authMode: 'oidc', authMethod: 'pilot_turn' }),
    ...overrides,
  };
  const runner = cloudTrailerRunner({ services, owner, trailers, media });
  return {
    runner, objects, storage, trailers, kept, calls,
    setRecordState: (state: TrailerRecordJobState) => { recordState = state; },
    setExport: (value: typeof exportState) => { exportState = value; },
  };
}

async function gameDir() {
  const root = await mkdtemp(path.join(tmpdir(), 'trailer-test-'));
  const dir = path.join(root, 'games', GAME);
  await mkdir(path.join(dir, 'assets'), { recursive: true });
  await writeFile(path.join(dir, 'game.json'), JSON.stringify({ title: 'Pop', cover: 'assets/cover.png' }));
  await writeFile(path.join(dir, 'index.html'), '<canvas></canvas>');
  await writeFile(path.join(dir, 'assets/cover.png'), 'png');
  return { root, dir };
}

const card = { title: 'Pop', description: 'Pop balloons', controls: 'Tap', genre: 'casual', orientation: 'landscape' } as never;
const recordingRun = (runId: string): StoredGameTrailer => ({ runId, status: 'recording', progress: 0, clips: [], updatedAt: new Date().toISOString() });

/** What worker-render leaves beside the staged game once it has recorded it. */
async function workerRecorded(objects: Map<string, Buffer>, runId: string, trailers: ReturnType<typeof fakeTrailers>) {
  const prefix = gameTrailerStagingPrefix(owner.workspaceId, runId);
  for (const index of [1, 2, 3]) objects.set(`${prefix}trailer/clips/${runId}-${index}.mp4`, Buffer.from(`clip-${index}`));
  objects.set(`${prefix}cover.png`, Buffer.from('cover'));
  objects.set(`${prefix}recording.json`, Buffer.from(JSON.stringify({
    clips: [1, 2, 3].map(index => `trailer/clips/${runId}-${index}.mp4`), hasAudio: false, cover: { name: 'cover.png', path: 'assets/cover.png' },
  })));
  trailers.current = { ...trailers.current!, status: 'composing', progress: 0.4 };
}

test('start stages the game revision and its card under the run, then queues its recording', async () => {
  const { runner, objects, calls } = setup();
  const { root, dir } = await gameDir();
  const runId = randomUUID();
  try {
    await runner.start({ gameId: GAME, publicId: GAME, runId, mode: 'playable_fail_close', game: card, gameDir: dir, job: recordingRun(runId) });
    const prefix = gameTrailerStagingPrefix(owner.workspaceId, runId);
    assert.deepEqual([...objects.keys()].sort(), [`${prefix}card.json`, `${prefix}game/assets/cover.png`, `${prefix}game/game.json`, `${prefix}game/index.html`]);
    assert.equal(JSON.parse(objects.get(`${prefix}card.json`)!.toString()).mode, 'playable_fail_close');
    assert.deepEqual(calls.enqueue, [{ workspaceId: owner.workspaceId, runId, gameId: GAME, mode: 'playable_fail_close' }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a failed start leaves nothing staged', async () => {
  const { runner, objects } = setup({ async enqueueRecord() { throw new Error('queue down'); } });
  const { root, dir } = await gameDir();
  const runId = randomUUID();
  try {
    await assert.rejects(runner.start({ gameId: GAME, publicId: GAME, runId, mode: 'default', game: card, gameDir: dir, job: recordingRun(runId) }), /queue down/);
    assert.equal(objects.size, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a run stays alive while its recording job may still finish, and fails once the job is gone', async () => {
  const { runner, trailers, objects, setRecordState } = setup();
  const runId = randomUUID();
  trailers.current = { ...recordingRun(runId), updatedAt: '2026-01-01T00:00:00.000Z' };
  objects.set(`${gameTrailerStagingPrefix(owner.workspaceId, runId)}game/index.html`, Buffer.from('x'));
  const alive = await runner.advance(GAME, trailers.current);
  assert.equal(alive.status, 'recording');
  assert.notEqual(trailers.current.updatedAt, '2026-01-01T00:00:00.000Z', 'reading the status renews the run');
  for (const state of ['failed', 'missing'] as const) {
    trailers.current = recordingRun(runId);
    setRecordState(state);
    const failed = await runner.advance(GAME, trailers.current);
    assert.equal(failed.status, 'failed', state);
    assert.match(failed.error ?? '', /^Recording failed/);
  }
  assert.equal(objects.size, 0, 'a failed run forgets its staged files');
});

test('a recorded run is composed into an editable project and rendered with the cloud export under run-scoped request IDs', async () => {
  const { runner, trailers, objects, calls, setRecordState } = setup();
  const runId = randomUUID();
  const prefix = gameTrailerStagingPrefix(owner.workspaceId, runId);
  objects.set(`${prefix}card.json`, Buffer.from(JSON.stringify({ publicId: GAME, mode: 'default', game: card })));
  trailers.current = recordingRun(runId);
  await workerRecorded(objects, runId, trailers);
  // The record job ended after the worker moved the run on; the reader still holds the recording state.
  setRecordState('completed');
  const rendering = await runner.advance(GAME, recordingRun(runId));
  assert.equal(rendering.status, 'rendering');
  assert.equal(rendering.projectId, 'project-1');
  assert.equal(rendering.exportJobId, 'export-1');

  const [{ ctx, input }] = calls.createProject as Array<{ ctx: { authMethod: string; role: string }; input: { requestId: string; initialFiles: Array<{ path: string; data?: Buffer; content?: string }> } }>;
  assert.equal(ctx.role, 'editor');
  assert.equal(input.requestId, `trailer-${runId}`);
  const files = new Map(input.initialFiles.map(file => [file.path, file]));
  for (const name of ['index.html', 'compositions/title-card.html', 'compositions/end-card.html', 'trailer.json', 'hyperframes.json', 'motion-project.json', 'assets/gsap.min.js', 'assets/cover.png']) {
    assert.ok(files.has(name), name);
  }
  assert.deepEqual([1, 2, 3].map(index => files.get(`assets/gameplay-${index}.mp4`)?.data?.toString()), ['clip-1', 'clip-2', 'clip-3']);
  const hyperframes = JSON.parse(files.get('hyperframes.json')!.content!);
  const [{ projectId, options }] = calls.startExport as Array<{ projectId: string; options: { requestId: string; expected: Record<string, unknown> } }>;
  assert.equal(projectId, 'project-1');
  assert.equal(options.requestId, `trailer-${runId}`);
  assert.deepEqual(options.expected, { width: hyperframes.width, height: hyperframes.height, fps: 30, duration: hyperframes.duration, audio: 'silent' });
});

test('a finished export is kept with the game in Shelf, earlier clips are dropped and the staged copy is removed', async () => {
  const { runner, trailers, objects, kept, setExport } = setup();
  const runId = randomUUID();
  const prefix = gameTrailerStagingPrefix(owner.workspaceId, runId);
  objects.set(`${prefix}card.json`, Buffer.from(JSON.stringify({ publicId: GAME, mode: 'default', game: card })));
  trailers.current = recordingRun(runId);
  await workerRecorded(objects, runId, trailers);
  kept.set('trailer/clips/old-run-1.mp4', Buffer.from('old'));
  trailers.current = { ...trailers.current, status: 'rendering', progress: 0.7, projectId: 'project-1', exportJobId: 'export-1' };

  assert.equal((await runner.advance(GAME, trailers.current)).status, 'rendering', 'a running export keeps the run rendering');
  objects.set(`workspaces/${owner.workspaceId}/exports/export-1/trailer.mp4`, Buffer.from('mp4'));
  setExport({ state: 'completed', s3Key: `workspaces/${owner.workspaceId}/exports/export-1/trailer.mp4` });
  const ready = await runner.advance(GAME, trailers.current);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.videoUrl, `/api/games/${GAME}/play/trailer/trailer.mp4`);
  assert.deepEqual(ready.clips, [1, 2, 3].map(index => `/api/games/${GAME}/play/trailer/clips/${runId}-${index}.mp4`));
  assert.equal(ready.exportJobId, undefined);
  assert.equal(kept.get('trailer/trailer.mp4')?.toString(), 'mp4');
  assert.ok(!kept.has('trailer/clips/old-run-1.mp4'));
  assert.equal([...objects.keys()].filter(key => key.startsWith(prefix)).length, 0);
});

test('a failed export fails the run with its reason', async () => {
  const { runner, trailers, setExport } = setup();
  const runId = randomUUID();
  trailers.current = { ...recordingRun(runId), status: 'rendering', projectId: 'project-1', exportJobId: 'export-1' };
  setExport({ state: 'failed', errorMessage: 'verification failed' });
  const failed = await runner.advance(GAME, trailers.current);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'Rendering failed: verification failed');
});
