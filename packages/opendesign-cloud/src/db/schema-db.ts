import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import type { Queryable, TransactionalDb } from './types.ts';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));
const MIGRATION_PREFIX_RE = /^(\d+)(?:_|\.sql$)/;
const SCHEMA_IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const MIGRATION_ADVISORY_LOCK_KEY = 73012026;

const PREVIOUS_MIGRATION_NAMES = new Map<string, string>([
  ['0003_design_core.sql', '0002_design_core.sql'],
  ['0005_design_project_moves.sql', '0004_design_project_moves.sql'],
  ['0006_pilot_runs.sql', '0005_pilot_runs.sql'],
]);

function assertSafeSchema(schema: string): string {
  if (!SCHEMA_IDENT_RE.test(schema)) {
    throw new Error(`Invalid OpenDesign PostgreSQL schema name: ${schema}`);
  }
  return schema;
}

export async function listOpenDesignMigrations(dir = MIGRATIONS_DIR): Promise<string[]> {
  const files = (await readdir(dir)).filter(name => name.endsWith('.sql')).sort();
  if (!files.length) throw new Error('No OpenDesign SQL migrations found');
  const seen = new Map<bigint, string>();
  for (const name of files) {
    const match = MIGRATION_PREFIX_RE.exec(name);
    if (!match) throw new Error(`Invalid OpenDesign migration filename: ${name}`);
    const seq = BigInt(match[1]!);
    const dup = seen.get(seq);
    if (dup) throw new Error(`Duplicate OpenDesign migration sequence ${match[1]}: ${dup}, ${name}`);
    seen.set(seq, name);
  }
  return files;
}

/**
 * Apply OpenDesign Cloud SQL migrations inside a dedicated PostgreSQL schema (`opendesign`)
 * so tables (`design_projects`, `design_project_versions`, `design_project_comments`,
 * `design_publications`, etc.) coexist safely with OpenGame's existing `public` schema.
 */
export async function migrateOpenDesignSchema(
  pool: Pool,
  options: { schema?: string; dir?: string } = {},
): Promise<string[]> {
  const schema = assertSafeSchema(options.schema ?? 'opendesign');
  const dir = options.dir ?? MIGRATIONS_DIR;
  const files = await listOpenDesignMigrations(dir);
  const applied: string[] = [];

  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
    try {
      await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      await client.query(`SET search_path TO "${schema}", public`);
      await client.query(`CREATE TABLE IF NOT EXISTS opendesign_schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);

      for (const version of files) {
        await client.query('BEGIN');
        try {
          await client.query(`SET LOCAL search_path TO "${schema}", public`);
          const previous = PREVIOUS_MIGRATION_NAMES.get(version);
          if (previous) {
            await client.query(
              'INSERT INTO opendesign_schema_migrations (version, applied_at) ' +
                'SELECT $1, applied_at FROM opendesign_schema_migrations WHERE version = $2 ON CONFLICT DO NOTHING',
              [version, previous],
            );
          }
          const result = await client.query(
            'INSERT INTO opendesign_schema_migrations (version) VALUES ($1) ON CONFLICT DO NOTHING',
            [version],
          );
          if (result.rowCount) {
            const sql = await readFile(join(dir, version), 'utf8');
            if (!sql.trim()) throw new Error(`Empty OpenDesign migration: ${version}`);
            await client.query(sql);
            applied.push(version);
          }
          await client.query('COMMIT');
        } catch (cause) {
          await client.query('ROLLBACK');
          throw new Error(`Failed OpenDesign migration ${version}`, { cause });
        }
      }
    } finally {
      await client.query('SET search_path TO public').catch(() => {});
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY]).catch(() => {});
    }
  } finally {
    client.release();
  }
  return applied;
}

function wrapClient(client: PoolClient): Queryable {
  return {
    async query<T extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]) {
      const result = await client.query<T>(text, values ? [...values] : undefined);
      return { rows: result.rows, rowCount: result.rowCount };
    },
  };
}

/**
 * Create a `TransactionalDb` bound to the isolated `opendesign` schema over OpenGame's shared PG Pool.
 * Every statement and transaction executes with `SET LOCAL search_path TO opendesign, public`,
 * ensuring zero cross-schema leakage back onto pooled connections used by OpenGame.
 */
export function createSchemaScopedDb(pool: Pool, schemaName = 'opendesign'): TransactionalDb {
  const schema = assertSafeSchema(schemaName);
  const setLocalPath = `SET LOCAL search_path TO "${schema}", public`;

  async function withTransaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(setLocalPath);
      const result = await fn(wrapClient(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    async query<T extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]) {
      return withTransaction(tx => tx.query<T>(text, values));
    },
    withTransaction,
  };
}
