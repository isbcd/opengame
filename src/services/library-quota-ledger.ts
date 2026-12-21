/**
 * Workspace library storage quota ledger (OPEND-8106).
 *
 * - `library_quota_ledger` holds one row per library version; `active` + `trash` rows count toward the plan quota.
 * - `library_quota_reservations` holds short-lived capacity holds (upload tickets). They are taken and checked under a
 *   per-workspace `pg_advisory_xact_lock`, so concurrent requests cannot jointly oversubscribe a workspace, and they
 *   stop counting once `expires_at` passes (timeout release) without needing a sweeper to run first.
 * - Enforcement is opt-in (`LIBRARY_QUOTA_HARD_BLOCK_ENABLED`); usage reporting and ledger sync are always on.
 */
import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import type { Database, DbExecutor, DbTransaction } from '../db/client.ts';
import { CloudError } from '../contracts/errors.ts';
import { libraryQuotaLedger, libraryQuotaReservations } from '../db/schema/index.ts';
import type { LibraryQuotaLedgerState } from '../db/schema/index.ts';
import { quotaForPlan, type LibraryQuotaSettings } from './library-quota-config.ts';
import type { GatewayCallContext, GatewayBillingSummary } from './model-gateway.ts';

/** Anything that may expose the platform gateway's billing summary (the worker's gateway port is narrower). */
type BillingSummarySource = {
  getBillingSummary?: (ctx: GatewayCallContext) => Promise<GatewayBillingSummary>;
};

export type LibraryWarningLevel = 'normal' | 'warning' | 'critical' | 'exceeded';

export interface LibraryUsageDto {
  workspaceId: string;
  plan: string;
  quotaBytes: number;
  limitBytes: number;
  usedBytes: number;
  activeBytes: number;
  trashBytes: number;
  reservedBytes: number;
  fileCount: number;
  activeFileCount: number;
  trashFileCount: number;
  usageRatio: number;
  warningLevel: LibraryWarningLevel;
  hardBlockEnabled: boolean;
  hardBlocked: boolean;
  asOf: string;
}

export interface LibraryQuotaExceededDetails extends Record<string, unknown> {
  quotaBytes: number;
  usedBytes: number;
  activeBytes: number;
  trashBytes: number;
  reservedBytes: number;
  requiredBytes: number;
  availableBytes: number;
  warningLevel: LibraryWarningLevel;
  suggestedAction: 'empty_trash' | 'upgrade';
}

type UsageInput = Pick<
  LibraryUsageDto,
  'quotaBytes' | 'usedBytes' | 'activeBytes' | 'trashBytes' | 'reservedBytes' | 'warningLevel'
>;

export function warningLevelFor(ratio: number, settings: LibraryQuotaSettings): LibraryWarningLevel {
  if (ratio >= 1) return 'exceeded';
  if (ratio >= settings.criticalRatio) return 'critical';
  if (ratio >= settings.warningRatio) return 'warning';
  return 'normal';
}

/** Pure capacity decision: `null` when the request fits (or enforcement is off), error details otherwise. */
export function quotaDecision(
  usage: UsageInput,
  requiredBytes: number,
  hardBlockEnabled: boolean,
): LibraryQuotaExceededDetails | null {
  const availableBytes = Math.max(0, usage.quotaBytes - usage.usedBytes - usage.reservedBytes);
  if (!hardBlockEnabled || requiredBytes <= availableBytes) return null;
  return {
    quotaBytes: usage.quotaBytes,
    usedBytes: usage.usedBytes,
    activeBytes: usage.activeBytes,
    trashBytes: usage.trashBytes,
    reservedBytes: usage.reservedBytes,
    requiredBytes,
    availableBytes,
    warningLevel: usage.warningLevel,
    suggestedAction: usage.trashBytes > 0 ? 'empty_trash' : 'upgrade',
  };
}

export function libraryQuotaExceededError(details: LibraryQuotaExceededDetails): CloudError {
  return new CloudError('LIBRARY_QUOTA_EXCEEDED', 'Library storage quota exceeded', {
    status: 413,
    applied: false,
    details,
  });
}

function toNumber(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Serializes quota-affecting work for one workspace for the rest of the transaction. */
export async function lockWorkspaceLibraryQuota(tx: DbTransaction, workspaceId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`library-quota:${workspaceId}`}, 0))`);
}

async function ledgerTotals(db: DbExecutor, workspaceId: string) {
  const rows = await db
    .select({
      state: libraryQuotaLedger.state,
      bytes: sql<string>`coalesce(sum(${libraryQuotaLedger.sizeBytes}), 0)`,
      count: sql<string>`count(*)`,
    })
    .from(libraryQuotaLedger)
    .where(and(eq(libraryQuotaLedger.workspaceId, workspaceId), inArray(libraryQuotaLedger.state, ['active', 'trash'])))
    .groupBy(libraryQuotaLedger.state);
  const active = rows.find((row) => row.state === 'active');
  const trash = rows.find((row) => row.state === 'trash');
  return {
    activeBytes: toNumber(active?.bytes),
    trashBytes: toNumber(trash?.bytes),
    activeFileCount: toNumber(active?.count),
    trashFileCount: toNumber(trash?.count),
  };
}

async function heldReservationBytes(db: DbExecutor, workspaceId: string, excludeRequestId?: string): Promise<number> {
  const conditions = [
    eq(libraryQuotaReservations.workspaceId, workspaceId),
    eq(libraryQuotaReservations.state, 'held'),
    sql`${libraryQuotaReservations.expiresAt} > now()`,
  ];
  if (excludeRequestId) conditions.push(sql`${libraryQuotaReservations.requestId} <> ${excludeRequestId}`);
  const [row] = await db
    .select({ bytes: sql<string>`coalesce(sum(${libraryQuotaReservations.sizeBytes}), 0)` })
    .from(libraryQuotaReservations)
    .where(and(...conditions));
  return toNumber(row?.bytes);
}

export async function getLibraryUsage(
  db: DbExecutor,
  workspaceId: string,
  plan: string,
  settings: LibraryQuotaSettings,
  options: { excludeReservationRequestId?: string } = {},
): Promise<LibraryUsageDto> {
  const totals = await ledgerTotals(db, workspaceId);
  const reservedBytes = await heldReservationBytes(db, workspaceId, options.excludeReservationRequestId);
  const quotaBytes = quotaForPlan(plan, settings);
  const usedBytes = totals.activeBytes + totals.trashBytes;
  const usageRatio = quotaBytes > 0 ? usedBytes / quotaBytes : 1;
  const warningLevel = warningLevelFor(usageRatio, settings);
  return {
    workspaceId,
    plan,
    quotaBytes,
    limitBytes: quotaBytes,
    usedBytes,
    activeBytes: totals.activeBytes,
    trashBytes: totals.trashBytes,
    reservedBytes,
    fileCount: totals.activeFileCount + totals.trashFileCount,
    activeFileCount: totals.activeFileCount,
    trashFileCount: totals.trashFileCount,
    usageRatio,
    warningLevel,
    hardBlockEnabled: settings.hardBlockEnabled,
    hardBlocked: settings.hardBlockEnabled && warningLevel === 'exceeded',
    asOf: new Date().toISOString(),
  };
}

export interface ReserveLibraryCapacityInput {
  workspaceId: string;
  plan: string;
  requestId: string;
  sizeBytes: number;
  settings: LibraryQuotaSettings;
}

/**
 * Atomically checks capacity and, when it fits, records a capacity hold that expires after the configured TTL.
 * Re-reserving the same `requestId` refreshes the hold instead of double counting it.
 */
export async function reserveLibraryCapacity(db: Database, input: ReserveLibraryCapacityInput): Promise<string | null> {
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0) {
    throw new CloudError('INVALID_ARGUMENT', 'sizeBytes must be a non-negative integer', { status: 400 });
  }
  return db.transaction(async (tx) => {
    await lockWorkspaceLibraryQuota(tx, input.workspaceId);
    const usage = await getLibraryUsage(tx, input.workspaceId, input.plan, input.settings, {
      excludeReservationRequestId: input.requestId,
    });
    const exceeded = quotaDecision(usage, input.sizeBytes, input.settings.hardBlockEnabled);
    if (exceeded) throw libraryQuotaExceededError(exceeded);
    const expiresAt = new Date(Date.now() + input.settings.reservationTtlSec * 1000);
    const [row] = await tx
      .insert(libraryQuotaReservations)
      .values({
        workspaceId: input.workspaceId,
        requestId: input.requestId,
        sizeBytes: input.sizeBytes,
        state: 'held',
        expiresAt,
      })
      .onConflictDoUpdate({
        target: [libraryQuotaReservations.workspaceId, libraryQuotaReservations.requestId],
        set: { sizeBytes: input.sizeBytes, state: 'held', expiresAt, updatedAt: new Date() },
      })
      .returning({ id: libraryQuotaReservations.id });
    return row?.id ?? null;
  });
}

/** Read-only capacity check under the workspace lock (no hold is taken). */
export async function assertLibraryCapacity(
  db: Database,
  input: Omit<ReserveLibraryCapacityInput, 'requestId'>,
): Promise<void> {
  if (!input.settings.hardBlockEnabled) return;
  await db.transaction(async (tx) => {
    await lockWorkspaceLibraryQuota(tx, input.workspaceId);
    const usage = await getLibraryUsage(tx, input.workspaceId, input.plan, input.settings);
    const exceeded = quotaDecision(usage, input.sizeBytes, true);
    if (exceeded) throw libraryQuotaExceededError(exceeded);
  });
}

/** Marks a hold as consumed (its bytes are now represented by a ledger row). No-op when it never existed. */
export async function commitLibraryReservation(db: DbExecutor, workspaceId: string, requestId: string): Promise<void> {
  await db
    .update(libraryQuotaReservations)
    .set({ state: 'committed', updatedAt: new Date() })
    .where(
      and(
        eq(libraryQuotaReservations.workspaceId, workspaceId),
        eq(libraryQuotaReservations.requestId, requestId),
        eq(libraryQuotaReservations.state, 'held'),
      ),
    );
}

/** Releases a hold that will not be used (aborted or failed upload). */
export async function releaseLibraryReservation(db: DbExecutor, workspaceId: string, requestId: string): Promise<void> {
  await db
    .update(libraryQuotaReservations)
    .set({ state: 'released', updatedAt: new Date() })
    .where(
      and(
        eq(libraryQuotaReservations.workspaceId, workspaceId),
        eq(libraryQuotaReservations.requestId, requestId),
        eq(libraryQuotaReservations.state, 'held'),
      ),
    );
}

/** Housekeeping: flips elapsed holds to `released`. Expired holds already stop counting without this. */
export async function releaseExpiredLibraryReservations(db: DbExecutor, now = new Date()): Promise<number> {
  const rows = await db
    .update(libraryQuotaReservations)
    .set({ state: 'released', updatedAt: now })
    .where(and(eq(libraryQuotaReservations.state, 'held'), lt(libraryQuotaReservations.expiresAt, now)))
    .returning({ id: libraryQuotaReservations.id });
  return rows.length;
}

export interface RecordLibraryVersionInput {
  workspaceId: string;
  assetId: string;
  assetVersionId: string;
  sizeBytes: number;
  trashed?: boolean;
  shelfProjectId?: string | null;
  shelfPath?: string | null;
}

/** Ledger sync for a newly committed library version. Run it in the transaction that inserts the version row. */
export async function recordLibraryVersion(db: DbExecutor, input: RecordLibraryVersionInput): Promise<void> {
  const state: LibraryQuotaLedgerState = input.trashed ? 'trash' : 'active';
  await db
    .insert(libraryQuotaLedger)
    .values({
      workspaceId: input.workspaceId,
      assetId: input.assetId,
      assetVersionId: input.assetVersionId,
      sizeBytes: input.sizeBytes,
      state,
      shelfProjectId: input.shelfProjectId ?? null,
      shelfPath: input.shelfPath ?? null,
    })
    .onConflictDoUpdate({
      target: [libraryQuotaLedger.assetVersionId],
      set: {
        sizeBytes: input.sizeBytes,
        state,
        shelfProjectId: input.shelfProjectId ?? null,
        shelfPath: input.shelfPath ?? null,
        updatedAt: new Date(),
      },
    });
}

/** Soft delete (`trash`) or restore (`active`) every live ledger row of an asset. */
export async function setAssetLedgerTrashed(
  db: DbExecutor,
  workspaceId: string,
  assetId: string,
  trashed: boolean,
): Promise<void> {
  await db
    .update(libraryQuotaLedger)
    .set({ state: trashed ? 'trash' : 'active', updatedAt: new Date() })
    .where(
      and(
        eq(libraryQuotaLedger.workspaceId, workspaceId),
        eq(libraryQuotaLedger.assetId, assetId),
        inArray(libraryQuotaLedger.state, ['active', 'trash']),
      ),
    );
}

/** Frees the quota of a permanently deleted asset (all versions) or of a single deleted version. */
export async function releaseLibraryLedger(
  db: DbExecutor,
  workspaceId: string,
  target: { assetId: string } | { assetVersionId: string },
): Promise<void> {
  const scope =
    'assetId' in target
      ? eq(libraryQuotaLedger.assetId, target.assetId)
      : eq(libraryQuotaLedger.assetVersionId, target.assetVersionId);
  await db
    .update(libraryQuotaLedger)
    .set({ state: 'released', updatedAt: new Date() })
    .where(and(eq(libraryQuotaLedger.workspaceId, workspaceId), scope, inArray(libraryQuotaLedger.state, ['active', 'trash'])));
}

export interface LibraryLedgerReconcileResult {
  workspaceId: string;
  repaired: boolean;
  driftBytes: number;
  driftFiles: number;
  missingRows: number;
  staleRows: number;
  checkedAt: string;
}

/**
 * Compares the ledger against the authoritative `asset_versions` rows of a workspace and, with `repair`, fixes the
 * ledger: inserts missing rows, corrects size/state, and releases rows whose version no longer exists.
 * Drift is reported as ledger minus truth (positive: ledger over-counts).
 */
export async function reconcileWorkspaceLibraryLedger(
  db: Database,
  workspaceId: string,
  options: { repair?: boolean } = {},
): Promise<LibraryLedgerReconcileResult> {
  const repair = options.repair === true;
  return db.transaction(async (tx) => {
    await lockWorkspaceLibraryQuota(tx, workspaceId);
    const truthRows = (await tx.execute(sql`
      SELECT av.id AS version_id, av.asset_id, av.size_bytes, av.shelf_project_id, av.shelf_path,
             CASE WHEN a.trashed THEN 'trash' ELSE 'active' END AS state
      FROM asset_versions av
      JOIN assets a ON a.id = av.asset_id
      WHERE av.workspace_id = ${workspaceId}
    `)).rows as Array<{
      version_id: string;
      asset_id: string;
      size_bytes: string | number;
      shelf_project_id: string | null;
      shelf_path: string | null;
      state: 'active' | 'trash';
    }>;
    const ledgerRows = await tx
      .select()
      .from(libraryQuotaLedger)
      .where(and(eq(libraryQuotaLedger.workspaceId, workspaceId), inArray(libraryQuotaLedger.state, ['active', 'trash'])));

    const truthByVersion = new Map(truthRows.map((row) => [row.version_id, row]));
    const ledgerByVersion = new Map(
      ledgerRows.filter((row) => row.assetVersionId).map((row) => [row.assetVersionId as string, row]),
    );
    const truthBytes = truthRows.reduce((sum, row) => sum + toNumber(row.size_bytes), 0);
    const ledgerBytes = ledgerRows.reduce((sum, row) => sum + toNumber(row.sizeBytes), 0);

    const missing = truthRows.filter((row) => !ledgerByVersion.has(row.version_id));
    const stale = ledgerRows.filter((row) => !row.assetVersionId || !truthByVersion.has(row.assetVersionId));
    const mismatched = ledgerRows.filter((row) => {
      const truth = row.assetVersionId ? truthByVersion.get(row.assetVersionId) : undefined;
      return truth && (toNumber(truth.size_bytes) !== toNumber(row.sizeBytes) || truth.state !== row.state);
    });

    if (repair) {
      for (const row of missing) {
        await recordLibraryVersion(tx, {
          workspaceId,
          assetId: row.asset_id,
          assetVersionId: row.version_id,
          sizeBytes: toNumber(row.size_bytes),
          trashed: row.state === 'trash',
          shelfProjectId: row.shelf_project_id,
          shelfPath: row.shelf_path,
        });
      }
      for (const row of mismatched) {
        const truth = truthByVersion.get(row.assetVersionId as string)!;
        await recordLibraryVersion(tx, {
          workspaceId,
          assetId: truth.asset_id,
          assetVersionId: truth.version_id,
          sizeBytes: toNumber(truth.size_bytes),
          trashed: truth.state === 'trash',
          shelfProjectId: truth.shelf_project_id,
          shelfPath: truth.shelf_path,
        });
      }
      if (stale.length > 0) {
        await tx
          .update(libraryQuotaLedger)
          .set({ state: 'released', updatedAt: new Date() })
          .where(inArray(libraryQuotaLedger.id, stale.map((row) => row.id)));
      }
    }

    return {
      workspaceId,
      repaired: repair,
      driftBytes: ledgerBytes - truthBytes,
      driftFiles: ledgerRows.length - truthRows.length,
      missingRows: missing.length,
      staleRows: stale.length,
      checkedAt: new Date().toISOString(),
    };
  });
}

/** Result of resolving a workspace's plan; `null` means the plan is unknown and the caller must fail open. */
export interface LibraryQuotaGuard {
  readonly settings: LibraryQuotaSettings;
  /** Plan name used for quota lookup, or `null` when billing is unavailable and the policy is `fail_open`. */
  resolvePlan(ctx: GatewayCallContext): Promise<string | null>;
  /** Pre-billing capacity interception for work whose result size is only estimated (generation, import). */
  assertCapacity(ctx: GatewayCallContext, requiredBytes: number): Promise<void>;
  /** Capacity check plus an expiring hold keyed by `requestId` (upload tickets). Returns whether a hold was taken. */
  reserve(ctx: GatewayCallContext, requestId: string, requiredBytes: number): Promise<boolean>;
}

export function createLibraryQuotaGuard(deps: {
  db: Database;
  gateway?: object;
  settings: LibraryQuotaSettings;
}): LibraryQuotaGuard {
  const { db, settings } = deps;
  const gateway = deps.gateway as BillingSummarySource | undefined;

  const resolvePlan = async (ctx: GatewayCallContext): Promise<string | null> => {
    const failure = settings.billingUnavailablePolicy === 'fail_closed' ? 'free' : null;
    if (!gateway?.getBillingSummary) return failure;
    try {
      const billing = await gateway.getBillingSummary(ctx);
      if (!billing || billing.unavailable || billing.plan === 'unknown') return failure;
      return billing.plan;
    } catch {
      return failure;
    }
  };

  return {
    settings,
    resolvePlan,
    async assertCapacity(ctx, requiredBytes) {
      if (!settings.hardBlockEnabled) return;
      const plan = await resolvePlan(ctx);
      if (plan === null) return;
      await assertLibraryCapacity(db, { workspaceId: ctx.workspaceId, plan, sizeBytes: requiredBytes, settings });
    },
    async reserve(ctx, requestId, requiredBytes) {
      if (!settings.hardBlockEnabled) return false;
      const plan = await resolvePlan(ctx);
      if (plan === null) return false;
      await reserveLibraryCapacity(db, { workspaceId: ctx.workspaceId, plan, requestId, sizeBytes: requiredBytes, settings });
      return true;
    },
  };
}
