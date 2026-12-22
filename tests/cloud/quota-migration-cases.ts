import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDbPool } from '../../src/db/client.ts';
import { runMigrations } from '../../src/db/migrate.ts';

const migrations = fileURLToPath(new URL('../../src/db/migrations', import.meta.url));

async function setup(t: TestContext, base: string) {
  const admin = createDbPool({ connectionString: base, max: 1 });
  const name = 'quota_' + randomUUID().replaceAll('-', '');
  const url = new URL(base);
  url.pathname = '/' + name;
  const connectionString = url.toString();
  const pool = createDbPool({ connectionString });
  const folder = await mkdtemp(path.join(tmpdir(), 'quota-migration-'));
  t.after(async () => {
    await pool.end();
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
      await rm(folder, { recursive: true, force: true });
    }
  });
  await admin.query(`CREATE DATABASE "${name}"`);
  await cp(migrations, folder, { recursive: true });
  const meta = path.join(folder, 'meta/_journal.json');
  const original = await readFile(meta, 'utf8');
  const journal = JSON.parse(original);
  journal.entries.length = 30;
  await writeFile(meta, JSON.stringify(journal));
  await runMigrations({ connectionString, migrationsFolder: folder });
  await writeFile(meta, original);
  await pool.query(`
    INSERT INTO users(oidc_sub,display_name) VALUES ('fixture','Owner');
    INSERT INTO workspaces(slug,name,owner_user_id,library_shelf_project_id) SELECT 'w','W',id,'shelf' FROM users;
    INSERT INTO assets(workspace_id,name,modality) SELECT id,'asset','image' FROM workspaces;
  `);
  const history = async () => (await pool.query('SELECT * FROM drizzle.__drizzle_migrations ORDER BY id')).rows;
  return { pool, connectionString, folder, history };
}

export function registerQuotaMigrationTests(base: string | undefined) {
  test('a blocked quota migration rolls back the entire batch and releases the startup lock for retry', { skip: !base }, async t => {
    const { pool, connectionString, history } = await setup(t, base!);
    const writer = await pool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query('LOCK TABLE asset_versions IN ROW EXCLUSIVE MODE');
      await assert.rejects(runMigrations({ connectionString, statementTimeoutMs: 15_000 }), { code: '55P03' });
      const result = await writer.query(`
        SELECT to_regclass('idx_auth_sessions_lineage_root') IS NOT NULL AS lineage,
          to_regclass('studio_products') IS NOT NULL AS products, library_shelf_shard_project_ids AS shards,
          to_regclass('library_quota_ledger') AS ledger, to_regclass('library_quota_reservations') AS reservations,
          NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' AND granted
            AND database=(SELECT oid FROM pg_database WHERE datname=current_database())) AS unlocked FROM workspaces
      `);
      assert.deepEqual(result.rows[0], { lineage: false, products: false, shards: [], ledger: null, reservations: null, unlocked: true });
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
    const partial = await history();
    assert.equal(partial.length, 30);
    assert.equal(Number(partial.at(-1).created_at), 1798012800000);
    await runMigrations({ connectionString });
    const complete = await history();
    assert.deepEqual(complete.slice(0, 30), partial);
    assert.equal(complete.length, 34);
    assert.equal(Number(complete[33].created_at), 1798444800000);
  });

  test('a second migration process waits beyond the DDL lock timeout and exits without replaying SQL', { skip: !base }, async t => {
    const { pool, connectionString, folder, history } = await setup(t, base!);
    const file = path.join(folder, '0033_library_quota_ledger.sql');
    await writeFile(file, 'SELECT pg_sleep(8);\n--> statement-breakpoint\n' + await readFile(file, 'utf8'));
    const start = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e',
      "import {runMigrations} from './src/db/migrate.ts'; await runMigrations({migrationsFolder:process.argv[1]})", folder],
    { env: { DATABASE_URL: connectionString }, timeout: 30_000 });
    const first = start();
    const second = (async () => {
      await t.waitFor(async () => {
        const result = await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event='PgSleep'`);
        assert.equal(result.rowCount, 1);
      }, { timeout: 10_000 });
      const started = Date.now();
      await start();
      assert.ok(Date.now() - started > 5_000);
    })();
    await Promise.all([first, second]);
    assert.equal((await history()).length, 34);
  });
}
