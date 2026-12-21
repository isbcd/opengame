import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { DEFAULT_LIBRARY_QUOTA_SETTINGS, type LibraryQuotaSettings } from '../src/services/library-quota-config.ts';
import {
  commitLibraryReservation,
  getLibraryUsage,
  recordLibraryVersion,
  releaseExpiredLibraryReservations,
  releaseLibraryLedger,
  releaseLibraryReservation,
  reserveLibraryCapacity,
  reconcileWorkspaceLibraryLedger,
  setAssetLedgerTrashed,
} from '../src/services/library-quota-ledger.ts';

const connectionString = process.env.OPENMOTION_TEST_DATABASE_URL;
const MIB = 1024 ** 2;
const enforcing: LibraryQuotaSettings = {
  ...DEFAULT_LIBRARY_QUOTA_SETTINGS,
  tiers: { free: 100 * MIB },
  hardBlockEnabled: true,
};

async function setup() {
  const { createDbHandle } = await import('../src/db/client.ts');
  const { runMigrations } = await import('../src/db/migrate.ts');
  await runMigrations({ connectionString: connectionString! });
  const handle = createDbHandle({ connectionString: connectionString! });
  const userId = randomUUID();
  const workspaceId = randomUUID();
  await handle.pool.query('INSERT INTO users(id,oidc_sub,display_name) VALUES($1,$2,$2)', [userId, userId]);
  await handle.pool.query('INSERT INTO workspaces(id,slug,name,owner_user_id) VALUES($1,$2,$2,$3)', [workspaceId, workspaceId, userId]);
  return { handle, workspaceId };
}

test('with PostgreSQL, ledger lifecycle, reservations and reconcile keep usage consistent', { skip: !connectionString }, async () => {
  const { handle, workspaceId } = await setup();
  const { db } = handle;
  try {
    const assetId = randomUUID();
    const versionId = randomUUID();
    await db.execute(sql`INSERT INTO assets(id, workspace_id, name, modality) VALUES (${assetId}, ${workspaceId}, 'a', 'image')`);
    await db.execute(sql`INSERT INTO asset_versions(id, workspace_id, asset_id, source, filename, sha256, size_bytes, mime_type, display_name)
      VALUES (${versionId}, ${workspaceId}, ${assetId}, 'upload', 'media.png', ${'a'.repeat(64)}, ${40 * MIB}, 'image/png', 'a')`);

    // Reconcile detects the missing ledger row, then repairs it.
    const dry = await reconcileWorkspaceLibraryLedger(db, workspaceId);
    assert.equal(dry.missingRows, 1);
    assert.equal(dry.driftBytes, -40 * MIB);
    assert.equal((await getLibraryUsage(db, workspaceId, 'free', enforcing)).usedBytes, 0, 'dry run changes nothing');
    await reconcileWorkspaceLibraryLedger(db, workspaceId, { repair: true });
    assert.equal((await reconcileWorkspaceLibraryLedger(db, workspaceId)).driftBytes, 0);
    assert.equal((await getLibraryUsage(db, workspaceId, 'free', enforcing)).activeBytes, 40 * MIB);

    // Soft delete keeps the bytes in the quota as trash; restore moves them back; delete frees them.
    await setAssetLedgerTrashed(db, workspaceId, assetId, true);
    let usage = await getLibraryUsage(db, workspaceId, 'free', enforcing);
    assert.deepEqual([usage.activeBytes, usage.trashBytes, usage.usedBytes], [0, 40 * MIB, 40 * MIB]);
    await setAssetLedgerTrashed(db, workspaceId, assetId, false);
    await recordLibraryVersion(db, { workspaceId, assetId, assetVersionId: versionId, sizeBytes: 40 * MIB });
    usage = await getLibraryUsage(db, workspaceId, 'free', enforcing);
    assert.equal(usage.activeBytes, 40 * MIB, 'recording the same version twice does not double count');

    // Reservations: capacity is checked and held atomically per workspace.
    await reserveLibraryCapacity(db, { workspaceId, plan: 'free', requestId: 'upload:1', sizeBytes: 40 * MIB, settings: enforcing });
    await assert.rejects(
      reserveLibraryCapacity(db, { workspaceId, plan: 'free', requestId: 'upload:2', sizeBytes: 40 * MIB, settings: enforcing }),
      (error: { code?: string; status?: number; details?: { availableBytes?: number } }) =>
        error.code === 'LIBRARY_QUOTA_EXCEEDED' && error.status === 413 && error.details?.availableBytes === 20 * MIB,
    );
    await releaseLibraryReservation(db, workspaceId, 'upload:1');
    await reserveLibraryCapacity(db, { workspaceId, plan: 'free', requestId: 'upload:2', sizeBytes: 40 * MIB, settings: enforcing });
    await commitLibraryReservation(db, workspaceId, 'upload:2');
    assert.equal((await getLibraryUsage(db, workspaceId, 'free', enforcing)).reservedBytes, 0);

    // Timeout release: an expired hold stops counting and the sweeper marks it released.
    await reserveLibraryCapacity(db, {
      workspaceId, plan: 'free', requestId: 'upload:3', sizeBytes: 50 * MIB,
      settings: { ...enforcing, reservationTtlSec: 1 },
    });
    assert.equal((await getLibraryUsage(db, workspaceId, 'free', enforcing)).reservedBytes, 50 * MIB);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal((await getLibraryUsage(db, workspaceId, 'free', enforcing)).reservedBytes, 0);
    assert.equal(await releaseExpiredLibraryReservations(db), 1);

    await releaseLibraryLedger(db, workspaceId, { assetId });
    assert.equal((await getLibraryUsage(db, workspaceId, 'free', enforcing)).usedBytes, 0);
  } finally {
    await handle.pool.query('DELETE FROM workspaces WHERE id=$1', [workspaceId]);
    await handle.pool.end();
  }
});

test('with PostgreSQL, concurrent reservations cannot oversubscribe a workspace', { skip: !connectionString }, async () => {
  const { handle, workspaceId } = await setup();
  try {
    const attempts = await Promise.allSettled(
      Array.from({ length: 8 }, (_, index) =>
        reserveLibraryCapacity(handle.db, {
          workspaceId, plan: 'free', requestId: `upload:race-${index}`, sizeBytes: 30 * MIB, settings: enforcing,
        }),
      ),
    );
    assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 3, '100 MiB fits exactly three 30 MiB holds');
    const usage = await getLibraryUsage(handle.db, workspaceId, 'free', enforcing);
    assert.equal(usage.reservedBytes, 90 * MIB);
  } finally {
    await handle.pool.query('DELETE FROM workspaces WHERE id=$1', [workspaceId]);
    await handle.pool.end();
  }
});
