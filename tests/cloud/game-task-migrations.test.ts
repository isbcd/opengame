import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDbHandle, createDbPool } from '../../src/db/client.ts';
import { runMigrations } from '../../src/db/migrate.ts';

const source = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url));
const base = process.env.OPENMOTION_TEST_DATABASE_URL || process.env.TEST_DATABASE_URL;
const expected = [
  'auth_sessions.lineage_root', 'idx_auth_sessions_lineage_root', 'studio_products', 'pk_studio_products',
  'idx_studio_products_owner_created', 'studio_products_user_id_users_id_fk', 'studio_products_workspace_id_workspaces_id_fk',
  'game_tasks', 'game_tasks_pkey', 'game_task_events', 'game_task_events_pkey', 'game_task_events_created',
].sort();

test('Game task migration order and database objects', { skip: !base }, async t => {
  const admin = createDbPool({ connectionString: base! });
  const folder = await mkdtemp(join(tmpdir(), 'game-migrations-'));
  t.after(async () => {
    await admin.end();
    await rm(folder, { recursive: true, force: true });
  });
  const journal = JSON.parse(await readFile(join(source, 'meta/_journal.json'), 'utf8'));
  const entries = journal.entries.slice(0, 32);
  t.diagnostic(JSON.stringify({ journal: entries.slice(28) }));
  const stage = async (name: string, selected: typeof entries) => {
    const dir = join(folder, name);
    await cp(source, dir, { recursive: true });
    await writeFile(join(dir, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: selected }));
    return dir;
  };
  const baseline = await stage('main', entries.slice(0, 29));
  const site = await stage('site', entries.slice(0, 31));
  const broken = await stage('out-of-order', [...entries.slice(0, 29), { ...entries[31], idx: 29 }]);
  for (const scenario of ['fresh', 'main', 'site', 'out-of-order', 'missing-object']) {
    await t.test(scenario, async sub => {
      const dbName = 'game_order_' + randomUUID().replaceAll('-', '');
      await admin.query('CREATE DATABASE "' + dbName + '"');
      const url = new URL(base!);
      url.pathname = '/' + dbName;
      const connectionString = url.toString();
      const db = createDbHandle({ connectionString });
      sub.after(async () => {
        await db.close();
        await admin.query('DROP DATABASE "' + dbName + '"');
      });
      const inventory = async () => {
        const history = await db.pool.query('SELECT created_at, hash FROM drizzle.__drizzle_migrations ORDER BY id');
        const objects = await db.pool.query(`SELECT relname AS name FROM pg_class
          WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1)
          UNION SELECT conname FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND conname = ANY($1)
          UNION SELECT table_name || '.' || column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'auth_sessions' AND column_name = 'lineage_root' AND udt_name = 'uuid'`, [expected]);
        return { history: history.rows.slice(28, 32), objects: objects.rows.map(row => row.name).sort() };
      };
      const apply = (migrationsFolder = source) => runMigrations({ connectionString, migrationsFolder });
      const reject = async (run: () => Promise<void>, reason: RegExp) => {
        await assert.rejects(run, error => {
          assert.ok(error instanceof Error);
          assert.match(error.message, reason);
          sub.diagnostic(error.message);
          return true;
        });
      };
      if (scenario === 'out-of-order') {
        await reject(() => apply(broken), /Migration order violation: expected 0029/);
        // Reproduce the old writer that committed 0031 before the prerequisites existed.
        await migrate(db.db, { migrationsFolder: broken });
        const before = await inventory();
        sub.diagnostic(JSON.stringify({ before }));
        await reject(() => apply(), /Migration order violation: .*0029/);
        const cli = spawnSync(process.execPath, [fileURLToPath(new URL('../../src/db/migrate.ts', import.meta.url))], {
          env: { DATABASE_URL: connectionString }, encoding: 'utf8', timeout: 30000,
        });
        assert.equal(cli.status, 1);
        const failure = JSON.parse(cli.stderr.trim().split('\n').at(-1)!);
        assert.match(failure.error, /Migration order violation: .*0029/);
        sub.diagnostic(JSON.stringify({ exit: cli.status, failure, after: await inventory() }));
        assert.deepEqual(await inventory(), before);
        return;
      }
      if (scenario !== 'fresh') {
        await apply(scenario === 'main' ? baseline : site);
        const before = await inventory();
        sub.diagnostic(JSON.stringify({ before }));
        assert.deepEqual(before.objects, scenario === 'main' ? [] : expected.filter(name => !name.startsWith('game_')));
      }
      if (scenario === 'missing-object') {
        await db.pool.query('DROP INDEX idx_studio_products_owner_created');
        await reject(() => apply(), /Migration object missing for 0030/);
        assert.ok(!(await inventory()).objects.includes('game_tasks'));
        return;
      }
      await apply();
      const after = await inventory();
      sub.diagnostic(JSON.stringify({ after }));
      assert.deepEqual(after.objects, expected);
      assert.deepEqual(after.history.map(row => Number(row.created_at)), entries.slice(28).map((entry: { when: number }) => entry.when));
      await apply();
      assert.deepEqual(await inventory(), after);
      sub.diagnostic('Repeated migration preserved the complete ledger and object inventory.');
    });
  }
});
