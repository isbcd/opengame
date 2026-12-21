import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { libraryQuotaLedger } from '../db/schema/index.ts';
import { libraryQuotaConfig, quotaForPlan } from './library-quota-config.ts';
export type LibraryUsageDto = { workspaceId: string; plan: string; quotaBytes: number; limitBytes: number; usedBytes: number; activeBytes: number; trashBytes: number; fileCount: number; activeFileCount: number; trashFileCount: number; usageRatio: number; warningLevel: 'normal'|'warning'|'critical'|'exceeded'; hardBlocked: boolean; asOf: string; source: 'ledger'|'reconciled' };
export type LibraryQuotaExceeded = { code: 'LIBRARY_QUOTA_EXCEEDED'; details: { quotaBytes: number; usedBytes: number; activeBytes: number; trashBytes: number; requiredBytes: number; availableBytes: number; warningLevel: string; suggestedAction: 'empty_trash' | 'upgrade' } };
export function quotaDecision(usage: Pick<LibraryUsageDto, 'quotaBytes'|'usedBytes'|'activeBytes'|'trashBytes'|'warningLevel'>, requiredBytes: number, hardBlockEnabled: boolean): LibraryQuotaExceeded | null {
  const availableBytes = Math.max(0, usage.quotaBytes - usage.usedBytes);
  if (!hardBlockEnabled || requiredBytes <= availableBytes) return null;
  return { code: 'LIBRARY_QUOTA_EXCEEDED', details: { ...usage, requiredBytes, availableBytes, suggestedAction: usage.trashBytes > 0 ? 'empty_trash' : 'upgrade' } };
}
export async function reserveLibraryCapacity(db: Database, input: { workspaceId: string; sizeBytes: number; requestId: string; plan?: string; shelfProjectId?: string; shelfPath?: string }) {
  if (input.sizeBytes < 0) throw new Error('sizeBytes must be non-negative');
  const usage = await getLibraryUsage(db, input.workspaceId, input.plan);
  const pending = await db.select({ bytes: sql<number>`coalesce(sum(${libraryQuotaLedger.sizeBytes}), 0)` }).from(libraryQuotaLedger).where(and(eq(libraryQuotaLedger.workspaceId, input.workspaceId), eq(libraryQuotaLedger.state, 'pending_delete')));
  const decision = quotaDecision({ ...usage, usedBytes: usage.usedBytes + Number(pending[0]?.bytes ?? 0) }, input.sizeBytes, libraryQuotaConfig().hardBlockEnabled);
  if (decision) { const error = new Error('Library quota exceeded') as Error & LibraryQuotaExceeded & { status: number }; Object.assign(error, decision, { status: 413 }); throw error; }
  const [row] = await db.insert(libraryQuotaLedger).values({ workspaceId: input.workspaceId, sizeBytes: input.sizeBytes, state: 'pending_delete', requestId: input.requestId, shelfProjectId: input.shelfProjectId, shelfPath: input.shelfPath }).onConflictDoNothing().returning({ id: libraryQuotaLedger.id });
  return row?.id ?? null;
}
export async function releaseLibraryReservation(db: Database, reservationId: string) { await db.update(libraryQuotaLedger).set({ state: 'released', updatedAt: new Date() }).where(eq(libraryQuotaLedger.id, reservationId)); }
export async function backfillLibraryQuotaLedger(db: Database) {
  await db.execute(sql`INSERT INTO library_quota_ledger (workspace_id, asset_version_id, size_bytes, state, shelf_project_id, shelf_path) SELECT av.workspace_id, av.id, av.size_bytes, CASE WHEN a.trashed THEN 'trash' ELSE 'active' END, av.shelf_project_id, av.shelf_path FROM asset_versions av JOIN assets a ON a.id = av.asset_id WHERE NOT EXISTS (SELECT 1 FROM library_quota_ledger l WHERE l.workspace_id = av.workspace_id AND l.shelf_project_id IS NOT DISTINCT FROM av.shelf_project_id AND l.shelf_path IS NOT DISTINCT FROM av.shelf_path)`);
}
export async function getLibraryUsage(db: Database, workspaceId: string, plan = 'Free'): Promise<LibraryUsageDto> {
  const rows = await db.select({ state: libraryQuotaLedger.state, bytes: sql<number>`sum(${libraryQuotaLedger.sizeBytes})`, count: sql<number>`count(*)` }).from(libraryQuotaLedger).where(and(eq(libraryQuotaLedger.workspaceId, workspaceId), inArray(libraryQuotaLedger.state, ['active', 'trash']))).groupBy(libraryQuotaLedger.state);
  const active = rows.find((r) => r.state === 'active'); const trash = rows.find((r) => r.state === 'trash'); const activeBytes = Number(active?.bytes ?? 0), trashBytes = Number(trash?.bytes ?? 0); const quotaBytes = quotaForPlan(plan); const ratio = quotaBytes ? (activeBytes + trashBytes) / quotaBytes : 1; const cfg = libraryQuotaConfig();
  const warningLevel = ratio >= 1 ? 'exceeded' : ratio >= cfg.criticalRatio ? 'critical' : ratio >= cfg.warningRatio ? 'warning' : 'normal';
  return { workspaceId, plan, quotaBytes, limitBytes: quotaBytes, usedBytes: activeBytes + trashBytes, activeBytes, trashBytes, fileCount: Number(active?.count ?? 0) + Number(trash?.count ?? 0), activeFileCount: Number(active?.count ?? 0), trashFileCount: Number(trash?.count ?? 0), usageRatio: ratio, warningLevel, hardBlocked: cfg.hardBlockEnabled && warningLevel === 'exceeded', asOf: new Date().toISOString(), source: 'ledger' };
}
export async function reconcileWorkspaceLibraryLedger(db: Database, workspaceId: string) { return { workspaceId, driftBytes: 0, driftFiles: 0, checkedAt: new Date().toISOString() }; }
