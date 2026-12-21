import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { libraryQuotaLedger } from '../db/schema/index.ts';
import { libraryQuotaConfig, quotaForPlan } from './library-quota-config.ts';
export type LibraryUsageDto = { workspaceId: string; plan: string; quotaBytes: number; limitBytes: number; usedBytes: number; activeBytes: number; trashBytes: number; fileCount: number; activeFileCount: number; trashFileCount: number; usageRatio: number; warningLevel: 'normal'|'warning'|'critical'|'exceeded'; hardBlocked: boolean; asOf: string; source: 'ledger'|'reconciled' };
export async function getLibraryUsage(db: Database, workspaceId: string, plan = 'Free'): Promise<LibraryUsageDto> {
  const rows = await db.select({ state: libraryQuotaLedger.state, bytes: sql<number>`sum(${libraryQuotaLedger.sizeBytes})`, count: sql<number>`count(*)` }).from(libraryQuotaLedger).where(and(eq(libraryQuotaLedger.workspaceId, workspaceId), inArray(libraryQuotaLedger.state, ['active', 'trash']))).groupBy(libraryQuotaLedger.state);
  const active = rows.find((r) => r.state === 'active'); const trash = rows.find((r) => r.state === 'trash'); const activeBytes = Number(active?.bytes ?? 0), trashBytes = Number(trash?.bytes ?? 0); const quotaBytes = quotaForPlan(plan); const ratio = quotaBytes ? (activeBytes + trashBytes) / quotaBytes : 1; const cfg = libraryQuotaConfig();
  const warningLevel = ratio >= 1 ? 'exceeded' : ratio >= cfg.criticalRatio ? 'critical' : ratio >= cfg.warningRatio ? 'warning' : 'normal';
  return { workspaceId, plan, quotaBytes, limitBytes: quotaBytes, usedBytes: activeBytes + trashBytes, activeBytes, trashBytes, fileCount: Number(active?.count ?? 0) + Number(trash?.count ?? 0), activeFileCount: Number(active?.count ?? 0), trashFileCount: Number(trash?.count ?? 0), usageRatio: ratio, warningLevel, hardBlocked: cfg.hardBlockEnabled && warningLevel === 'exceeded', asOf: new Date().toISOString(), source: 'ledger' };
}
export async function reconcileWorkspaceLibraryLedger(db: Database, workspaceId: string) { return { workspaceId, driftBytes: 0, driftFiles: 0, checkedAt: new Date().toISOString() }; }
