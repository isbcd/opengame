import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { forgetGameProjects, gameProjectsFor } from '../../game-projects.ts';
import { createCloudGameTools } from '../../gateway/cloud/game-tools.ts';
import { loadShelfSdk, setGameShelfForTesting, type ShelfClient } from '../../gateway/cloud/shelf/client.ts';
import { cloudDataDir } from '../../shared/cloud-data-dir.ts';
import { GAME_RECEIPT_CONFLICT, GAME_SAVE_CONFLICT } from '../../src/contracts/game-store.ts';
import { createPgChatProjectStores } from '../../src/services/agent-chat-projects.ts';
import { createPgGameStores } from '../../src/services/game-stores.ts';
import { WorkspaceStore } from '../../workspace.ts';

test('PostgreSQL game store: games per person, exactly-once receipts and one delivery per game at a time',
  { skip: !process.env.OPENMOTION_TEST_DATABASE_URL }, async () => {
    const { createDbHandle } = await import('../../src/db/client.ts');
    const { runMigrations } = await import('../../src/db/migrate.ts');
    const connectionString = process.env.OPENMOTION_TEST_DATABASE_URL!;
    await runMigrations({ connectionString });
    const handle = createDbHandle({ connectionString });
    const owner = { workspaceId: randomUUID(), userId: randomUUID() };
    const other = { workspaceId: owner.workspaceId, userId: randomUUID() };
    const { pool } = handle;
    try {
      for (const user of [owner.userId, other.userId]) {
        await pool.query('INSERT INTO users(id,oidc_sub,display_name) VALUES($1,$2,$2)', [user, user]);
      }
      await pool.query('INSERT INTO workspaces(id,slug,name,owner_user_id) VALUES($1,$2,$2,$3)', [owner.workspaceId, owner.workspaceId, owner.userId]);
      // Two replicas share the database.
      const a = createPgGameStores(handle.db).forOwner(owner);
      const b = createPgGameStores(handle.db).forOwner(owner);
      const theirs = createPgGameStores(handle.db).forOwner(other);

      // Games are kept per person; the same game ID may belong to two people.
      const gameId = randomUUID();
      await a.place({ id: gameId, title: 'Mine' }, '/unused');
      await theirs.place({ id: gameId, title: 'Theirs' }, '/unused');
      await assert.rejects(b.place({ id: gameId, title: 'Again' }, '/unused'), 'a game is placed once');
      assert.deepEqual(await b.read(gameId), { id: gameId, title: 'Mine' });
      assert.deepEqual(await b.ids(), [gameId]);
      assert.deepEqual(await createPgGameStores(handle.db).ownersOf(gameId),
        [owner, other].sort((x, y) => x.userId.localeCompare(y.userId)));

      // A save based on an older read is refused, so two replicas do not overwrite each other's changes.
      const readByA = (await a.read(gameId))!, readByB = (await b.read(gameId))!;
      await a.save({ ...readByA, status: 'ready' }, readByA);
      await assert.rejects(b.save({ ...readByB, title: 'Stale' }, readByB), { code: GAME_SAVE_CONFLICT });
      await a.save({ ...readByA, status: 'ready', title: 'Again' }, readByA);
      assert.deepEqual(await b.read(gameId), { id: gameId, title: 'Again', status: 'ready' }, 'a save counts as a read of what it saved');
      await b.save({ id: gameId, title: 'Renamed', unicode: 'a\u0000b' });
      assert.deepEqual(await a.read(gameId), { id: gameId, title: 'Renamed', unicode: 'ab' }, 'text jsonb refuses is cleaned');
      assert.equal((await theirs.read(gameId))?.title, 'Theirs');
      await a.remove(gameId);
      assert.equal(await b.read(gameId), null);
      await assert.rejects(b.save({ id: gameId, title: 'Back' }), { code: 'ENOENT' }, 'saving does not bring a deleted game back');
      await a.remove(gameId);
      assert.deepEqual(await createPgGameStores(handle.db).ownersOf(gameId), [other]);

      // A request key records one intent; another request under the same key is refused.
      const key = 'a'.repeat(64);
      const created = randomUUID();
      const intent = { fingerprint: 'f1', gameId: created, shelfRequestId: 'shelf-1' };
      assert.equal(await a.readIntent(key), undefined);
      assert.deepEqual(await a.installIntent(key, intent), intent);
      assert.deepEqual(await b.installIntent(key, { ...intent, shelfRequestId: 'other' }), intent, 'the recorded intent wins');
      await assert.rejects(b.installIntent(key, { ...intent, fingerprint: 'f2' }), { code: GAME_RECEIPT_CONFLICT });
      assert.equal(await theirs.readIntent(key), undefined, 'request keys are per person');
      const [receipt] = (await pool.query(
        `SELECT state, expires_at = 'infinity'::timestamptz AS forever FROM idempotency_receipts WHERE workspace_id = $1 AND request_id = $2`,
        [owner.workspaceId, key],
      )).rows;
      assert.deepEqual(receipt, { state: 'pending', forever: true }, 'a game receipt does not expire');

      // Two attempts complete concurrently: one completion and its game are recorded, both see the winner.
      const attempt = (attemptId: string) => ({ ...intent, attemptId, result: { attemptId } });
      const [first, second] = await Promise.all([
        a.complete(key, attempt('x'), { id: created, title: 'From x' }, '/unused'),
        b.complete(key, attempt('y'), { id: created, title: 'From y' }, '/unused'),
      ]);
      assert.deepEqual(first, second);
      assert.equal((await a.read(created))?.title, `From ${first.attemptId}`);
      assert.deepEqual(await b.readCompletion(key), first);
      assert.deepEqual(await b.settle(key, first), await a.read(created));
      await a.remove(created);
      assert.equal(await b.settle(key, first), null, 'a completed game deleted since is reported missing');
      assert.deepEqual(await a.complete(key, attempt('z'), { id: created, title: 'From z' }, '/unused'), first);
      assert.equal(await a.read(created), null, 'a completed receipt does not record its game again');

      // A completion keeps a game already kept under its ID.
      const kept = randomUUID();
      const keptKey = 'b'.repeat(64);
      await a.place({ id: kept, title: 'Earlier' }, '/unused');
      await a.installIntent(keptKey, { fingerprint: 'k', gameId: kept });
      await a.complete(keptKey, { fingerprint: 'k', gameId: kept, attemptId: 'k1' }, { id: kept, title: 'Later' }, '/unused');
      assert.equal((await a.read(kept))?.title, 'Earlier');

      // Deliveries of one game wait for each other; another game's delivery does not wait.
      const order: string[] = [];
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const firstDelivery = a.withDeliveryLock(kept, async () => { order.push('first:start'); await held; order.push('first:end'); });
      await new Promise(resolve => setTimeout(resolve, 50));
      const secondDelivery = b.withDeliveryLock(kept, async () => { order.push('second'); });
      await b.withDeliveryLock(created, async () => { order.push('other game'); });
      await new Promise(resolve => setTimeout(resolve, 50));
      release();
      await Promise.all([firstDelivery, secondDelivery]);
      assert.deepEqual(order, ['first:start', 'other game', 'first:end', 'second']);
      assert.equal(await a.withDeliveryLock(kept, async () => 'result'), 'result');

      // A delivery's reads and saves use the connection holding its lock: one connection is enough for it.
      const single = createDbHandle({ connectionString, max: 1, connectionTimeoutMs: 2_000 });
      try {
        const store = createPgGameStores(single.db).forOwner(owner);
        const delivered = await store.withDeliveryLock(kept, async () => {
          const game = (await store.read(kept))!;
          await store.save({ ...game, shelfFiles: 'digest' }, game);
          return store.read(kept);
        });
        assert.equal(delivered?.shelfFiles, 'digest');
        assert.equal((await a.read(kept))?.shelfFiles, 'digest', 'the save is committed with the lock');
      } finally {
        await single.close();
      }
    } finally {
      await handle.close();
    }
  });

test('PostgreSQL two-replica turn create guard: concurrent creates make 1 game, failed first rolls back, receipt never expires (OPEND-6677)',
  { skip: !process.env.OPENMOTION_TEST_DATABASE_URL }, async () => {
    const { createDbHandle } = await import('../../src/db/client.ts');
    const { runMigrations } = await import('../../src/db/migrate.ts');
    const { ShelfError } = loadShelfSdk();
    const connectionString = process.env.OPENMOTION_TEST_DATABASE_URL!;
    await runMigrations({ connectionString });
    const handleA = createDbHandle({ connectionString });
    const handleB = createDbHandle({ connectionString });
    const owner = { workspaceId: randomUUID(), userId: randomUUID() };
    const chatId = `chat-pg-g1-${randomUUID()}`;
    const rootDir = await mkdtemp(path.join(tmpdir(), 'pg-game-turn-guard-'));
    const replicaADir = path.join(rootDir, 'replica-a');
    const replicaBDir = path.join(rootDir, 'replica-b');
    const ownerDirA = cloudDataDir(replicaADir, owner);
    const ownerDirB = cloudDataDir(replicaBDir, owner);
    await Promise.all([mkdir(ownerDirA, { recursive: true }), mkdir(ownerDirB, { recursive: true })]);
    setGameShelfForTesting(null);

    try {
      await handleA.pool.query('INSERT INTO users(id,oidc_sub,display_name) VALUES($1,$2,$2)', [owner.userId, owner.userId]);
      await handleA.pool.query('INSERT INTO workspaces(id,slug,name,owner_user_id) VALUES($1,$2,$2,$3)', [owner.workspaceId, owner.workspaceId, owner.userId]);
      await handleA.pool.query(
        'INSERT INTO agent_chats(workspace_id,user_id,chat_id,version,data) VALUES($1,$2,$3,1,$4::jsonb)',
        [owner.workspaceId, owner.userId, chatId, JSON.stringify({ id: chatId, title: 'G1 PG', state: 'running', artifacts: [], createdAt: 1, updatedAt: 1 })],
      );

      let shelfCreates = 0;
      let failNextShelf = false;
      let gateActive = false;
      let enteredShelf!: () => void;
      let releaseShelf!: () => void;
      const armGate = () => {
        gateActive = true;
        const entered = new Promise<void>(resolve => { enteredShelf = resolve; });
        const released = new Promise<void>(resolve => { releaseShelf = resolve; });
        return { entered, released };
      };
      let gate = armGate();
      const shelf = {
        async createProject(input: { requestId: string }) {
          shelfCreates += 1;
          if (failNextShelf) {
            failNextShelf = false;
            throw new ShelfError('unavailable', 'Shelf down', { status: 503 });
          }
          if (gateActive) {
            gateActive = false;
            enteredShelf();
            await gate.released;
          }
          return { projectId: `shelf-${shelfCreates}`, revision: 'r1' };
        },
      } as unknown as ShelfClient;

      const makeReplica = (db: typeof handleA.db, dataDir: string, turnCreateWaitMs: number) => {
        const gameStores = createPgGameStores(db);
        const chatProjects = createPgChatProjectStores(db);
        let store: WorkspaceStore | undefined;
        return createCloudGameTools({
          storeFor: async () => {
            if (!store) {
              store = new WorkspaceStore(cloudDataDir(dataDir, owner));
              const games = gameProjectsFor(store.directory);
              games.setShelfClient(shelf, dataDir);
              games.setGameStore(gameStores.forOwner(owner));
            }
            return store;
          },
          shelf,
          projects: chatProjects,
          turnCreateWaitMs,
          mountProject: async (_owner, _claims, project) => ({
            name: project.projectId,
            shelfProjectId: project.shelfProjectId!,
            path: `/workspace/projects/${project.projectId}/`,
            access: 'rw',
            writable: true,
          }),
        });
      };

      const replicaA = makeReplica(handleA.db, replicaADir, 5_000);
      const replicaB = makeReplica(handleB.db, replicaBDir, 5_000);

      // 1. Concurrent creates on two independent PG replicas -> 1 game, 1 Shelf project, 1 agent_chat_projects row.
      const turn1 = { ...owner, chatId, turnId: `og-turn:${chatId}:1` };
      const pendingA = replicaA.createGame(turn1, {
        action: 'create',
        requestId: 'pg-req-a',
        fields: { prompt: 'First PG game', title: 'First PG Game' },
      });
      await gate.entered;
      const pendingB = replicaB.createGame(turn1, {
        action: 'create',
        requestId: 'pg-req-b',
        fields: { prompt: 'Second PG game', title: 'Second PG Game' },
      });
      await new Promise(resolve => setTimeout(resolve, 60));
      releaseShelf();
      const [resA, resB] = await Promise.all([pendingA, pendingB]);
      assert.equal(shelfCreates, 1);
      assert.equal(resA.projectId, resB.projectId);
      assert.equal(resA.title, 'First PG Game');
      assert.equal(resB.title, 'First PG Game');
      assert.equal(resA.alreadyExists, undefined);
      assert.equal(resB.alreadyExists, true);
      assert.match(resB.note ?? '', new RegExp(resA.projectId));

      const gameRows = (await handleA.pool.query(
        'SELECT game_id FROM games WHERE workspace_id = $1 AND user_id = $2',
        [owner.workspaceId, owner.userId],
      )).rows;
      assert.equal(gameRows.length, 1);
      const chatProjectRows = (await handleA.pool.query(
        'SELECT project_id FROM agent_chat_projects WHERE workspace_id = $1 AND user_id = $2 AND chat_id = $3',
        [owner.workspaceId, owner.userId, chatId],
      )).rows;
      assert.equal(chatProjectRows.length, 1);
      const receiptRows = (await handleA.pool.query(
        `SELECT state, expires_at = 'infinity'::timestamptz AS forever FROM idempotency_receipts WHERE workspace_id = $1 AND scope = $2`,
        [owner.workspaceId, `og-game:${owner.userId}`],
      )).rows;
      assert.deepEqual(receiptRows, [{ state: 'completed', forever: true }]);

      // Cross-replica: Replica B distinguishes same requestId replay vs different requestId with identical brief.
      const replayOnB = await replicaB.createGame(turn1, {
        action: 'create',
        requestId: 'pg-req-a',
        fields: { prompt: 'First PG game', title: 'First PG Game' },
      });
      assert.deepEqual(replayOnB, resA);
      const sameBriefDiffReqOnB = await replicaB.createGame(turn1, {
        action: 'create',
        requestId: 'pg-req-c',
        fields: { prompt: 'First PG game', title: 'First PG Game' },
      });
      assert.equal(sameBriefDiffReqOnB.projectId, resA.projectId);
      assert.equal(sameBriefDiffReqOnB.alreadyExists, true);
      assert.equal(shelfCreates, 1);

      // 2. Failed first create on Replica A rolls back the PG transaction; Replica B creates 1 game with a new requestId.
      const turn2 = { ...owner, chatId, turnId: `og-turn:${chatId}:2` };
      failNextShelf = true;
      await assert.rejects(
        replicaA.createGame(turn2, {
          action: 'create',
          requestId: 'pg-fail-1',
          fields: { prompt: 'Failing first attempt', title: 'Failing Attempt' },
        }),
        (err: Error & { status?: number }) => err.status === 503,
      );
      const afterFailReceipts = (await handleA.pool.query(
        `SELECT count(*)::int AS n FROM idempotency_receipts WHERE workspace_id = $1 AND scope = $2`,
        [owner.workspaceId, `og-game:${owner.userId}`],
      )).rows[0].n;
      assert.equal(afterFailReceipts, 1, 'failed turn 2 create rolled back cleanly without leaving a pending receipt');
      const recovered = await replicaB.createGame(turn2, {
        action: 'create',
        requestId: 'pg-recover-2',
        fields: { prompt: 'Recovered PG game', title: 'Recovered PG Game' },
      });
      assert.notEqual(recovered.projectId, resA.projectId);
      assert.equal(recovered.title, 'Recovered PG Game');
      assert.equal(recovered.alreadyExists, undefined);
      assert.equal(shelfCreates, 3);

      // 3. Bounded wait timeout on Replica B while Replica A holds the PG advisory lock.
      const shortWaitReplicaB = makeReplica(handleB.db, replicaBDir, 120);
      gate = armGate();
      const turn3 = { ...owner, chatId, turnId: `og-turn:${chatId}:3` };
      const slowA = replicaA.createGame(turn3, {
        action: 'create',
        requestId: 'pg-slow-a',
        fields: { prompt: 'Slow PG game', title: 'Slow PG Game' },
      });
      await gate.entered;
      await assert.rejects(
        shortWaitReplicaB.createGame(turn3, {
          action: 'create',
          requestId: 'pg-waiter-b',
          fields: { prompt: 'Waiter PG game', title: 'Waiter PG Game' },
        }),
        (err: Error & { status?: number; code?: string }) => err.status === 503 && err.code === 'game_creation_in_progress',
      );
      assert.equal(shelfCreates, 4);
      releaseShelf();
      const slowResult = await slowA;
      assert.equal(slowResult.title, 'Slow PG Game');
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(shelfCreates, 4);
      const afterRetry = await shortWaitReplicaB.createGame(turn3, {
        action: 'create',
        requestId: 'pg-waiter-b',
        fields: { prompt: 'Waiter PG game', title: 'Waiter PG Game' },
      });
      assert.equal(afterRetry.projectId, slowResult.projectId);
      assert.equal(afterRetry.alreadyExists, true);
      assert.equal(shelfCreates, 4);
    } finally {
      setGameShelfForTesting(undefined);
      forgetGameProjects(ownerDirA);
      forgetGameProjects(ownerDirB);
      try {
        await handleA.pool.query('DELETE FROM workspaces WHERE id = $1', [owner.workspaceId]);
        await handleA.pool.query('DELETE FROM users WHERE id = $1', [owner.userId]);
      } finally {
        await Promise.all([handleA.close(), handleB.close()]);
        await rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  });
