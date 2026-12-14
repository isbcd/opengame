import { and, eq, gt, sql } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { asUpdate } from '../db/helpers.ts';
import { jobs } from '../db/schema/jobs.ts';
import type { GameOwner } from '../contracts/game-store.ts';
import type { RenderExportPayloadMap } from '../contracts/jobs.ts';
import { isUuid } from '../../shared/project-validation.ts';

export type TrailerRun = GameOwner & { gameId: string; runId: string };
export type TrailerMode = RenderExportPayloadMap['game_trailer_record']['mode'];

// Only the API creates this marker, before the first staging write. No bearer secret in the job.
export interface TrailerStage {
  mode: TrailerMode;
  directory: string;
  expires: number;
  phase: 'staging' | 'issued' | 'claimed' | 'submitting' | 'closed' | 'cleaned';
  dispatchId?: string;
  digest?: string;
}

export interface TrailerRow {
  run: TrailerRun;
  state: string;
  status: string;
  terminal: boolean;
  stage?: TrailerStage;
}

export interface TrailerJournal {
  // Serialize decisions on one authoritative job. Never perform object I/O inside a decision.
  update<T>(run: TrailerRun, decide: (row: TrailerRow, now: number) => T): Promise<T>;
  resolve(workspaceId: string, runId: string): Promise<TrailerRun>;
  scan(after?: string): Promise<{ id: string; run: TrailerRun }[]>;
}

export function sameRun(a: TrailerRun, b: TrailerRun): boolean {
  return a.workspaceId === b.workspaceId && a.runId === b.runId && a.userId === b.userId && a.gameId === b.gameId;
}

function identity(row: typeof jobs.$inferSelect): TrailerRun {
  const { userId, gameId } = row.inputPayload;
  if (!isUuid(row.requestId) || !isUuid(row.workspaceId) || typeof userId !== 'string' || !userId ||
      typeof gameId !== 'string' || !gameId || row.resultJson?.runId !== row.requestId) {
    throw new Error('Invalid trailer identity');
  }
  return { workspaceId: row.workspaceId, runId: row.requestId, userId, gameId };
}

export function pgTrailerJournal(db: Database): TrailerJournal {
  return {
    async update(run, decide) {
      return db.transaction(async tx => {
        const rows = await tx.select().from(jobs).where(and(
          eq(jobs.kind, 'game_trailer'), eq(jobs.workspaceId, run.workspaceId), eq(jobs.requestId, run.runId),
        )).limit(2).for('update');
        const job = rows[0];
        if (rows.length !== 1 || !job || !sameRun(identity(job), run)) throw new Error('Trailer binding rejected');
        const clock = await tx.execute(sql`select (extract(epoch from clock_timestamp()) * 1000)::bigint as ms`);
        const now = Number(clock.rows[0].ms);
        if (!Number.isSafeInteger(now)) throw new Error('Invalid trailer clock');
        const row: TrailerRow = {
          run: identity(job), state: job.state, status: String(job.resultJson?.status),
          terminal: job.terminalAt !== null,
          stage: structuredClone(job.inputPayload.trailerStage as TrailerStage | undefined),
        };
        const answer = decide(row, now);
        const changed = row.status !== job.resultJson?.status;
        if (!changed && JSON.stringify(row.stage) === JSON.stringify(job.inputPayload.trailerStage)) return answer;
        if (job.deletedAt && row.stage?.phase === 'cleaned') {
          await tx.delete(jobs).where(eq(jobs.id, job.id));
          return answer;
        }
        const updatedAt = new Date(now);
        // The gateway uses this timestamp as its optimistic lock.
        if (updatedAt.toISOString() === job.resultJson?.updatedAt) updatedAt.setTime(now + 1);
        const failed = row.status === 'failed';
        const patch = failed ? { status: 'failed', error: 'Recording failed or expired' } : { status: 'composing', progress: 0.4 };
        await tx.update(jobs).set(asUpdate(jobs, {
          inputPayload: { ...job.inputPayload, trailerStage: row.stage },
          ...(changed ? {
            updatedAt, state: failed ? 'failed' as const : 'running' as const,
            stage: row.status, terminalAt: failed ? updatedAt : null, progress: failed ? 0 : 40,
            errorMessage: failed ? 'Recording failed or expired' : null,
            resultJson: { ...job.resultJson, ...patch, updatedAt: updatedAt.toISOString() },
          } : {}),
        })).where(eq(jobs.id, job.id));
        return answer;
      });
    },
    async resolve(workspaceId, runId) {
      const rows = await db.select().from(jobs).where(and(
        eq(jobs.kind, 'game_trailer'), eq(jobs.workspaceId, workspaceId), eq(jobs.requestId, runId),
      )).limit(2);
      if (rows.length !== 1) throw new Error('Invalid trailer binding');
      return identity(rows[0]);
    },
    async scan(after) {
      const rows = await db.select().from(jobs).where(and(
        eq(jobs.kind, 'game_trailer'),
        sql`${jobs.inputPayload}->'trailerStage'->>'phase' <> 'cleaned'`,
        after ? gt(jobs.id, after) : undefined,
      )).orderBy(jobs.id).limit(64);
      return rows.map(row => ({ id: row.id, run: identity(row) }));
    },
  };
}
