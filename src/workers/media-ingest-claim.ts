import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { DbExecutor } from '../db/client.ts';
import { queuedDeliveryWhere, renewDeliveryClaim, type RecoverableDelivery } from '../db/queued-delivery.ts';
import { asUpdate } from '../db/helpers.ts';
import { jobs } from '../db/schema/jobs.ts';
import { jobChannel } from '../infra/redis.ts';
import type { MediaIngestDeps } from './media-ingest.ts';

type Identity = { jobId: string; workspaceId: string };

export async function claimIngest(
  deps: MediaIngestDeps,
  job: Identity,
  name: Exclude<RecoverableDelivery, 'export_render'>,
) {
  const now = new Date();
  const claimToken = randomUUID();
  const stage = name === 'upload_commit' ? 'probing' : name === 'url_fetch' ? 'downloading' : name;
  const [claimed] = await deps.db.update(jobs).set(asUpdate(jobs, {
    state: 'running', stage, workerId: deps.workerId, claimToken, startedAt: now, updatedAt: now,
    progress: stage === 'probing' ? 20 : stage === 'downloading' ? 15 : 0,
  })).where(queuedDeliveryWhere(name, job)).returning({ id: jobs.id });
  return claimed ? { claimToken, heartbeat: renewDeliveryClaim(deps.db, deps.logger, job.jobId, claimToken) } : null;
}

export function ownsIngest(job: Identity, token: string) {
  return and(eq(jobs.id, job.jobId), eq(jobs.workspaceId, job.workspaceId),
    eq(jobs.claimToken, token), eq(jobs.state, 'running'), isNull(jobs.deletedAt));
}

export async function completeIngest(db: DbExecutor, job: Identity, token: string, resultJson: Record<string, unknown>) {
  const now = new Date();
  const [finished] = await db.update(jobs).set(asUpdate(jobs, {
    state: 'completed', stage: 'completed', progress: 100, resultJson, terminalAt: now, updatedAt: now,
  })).where(ownsIngest(job, token)).returning({ id: jobs.id });
  if (!finished) throw new Error('COMMAND_CANCELLED');
}

export async function failStudioIngest(
  deps: MediaIngestDeps, job: Identity, token: string, stage: string, error: unknown,
): Promise<never> {
  const now = new Date();
  const retry = deps.isFinalAttempt === false;
  const [updated] = await deps.db.update(jobs).set(asUpdate(jobs, {
    ...(retry
      ? { state: 'queued', stage }
      : { state: 'failed', stage: 'failed', failureStage: stage, terminalAt: now, errorCode: 'IMPORT_FAILED' }),
    claimToken: null, workerId: null, updatedAt: now,
  })).where(ownsIngest(job, token)).returning({ id: jobs.id });
  if (updated && !retry) {
    await deps.eventBus.publish(jobChannel(job.jobId), {
      jobId: job.jobId, workspaceId: job.workspaceId, kind: 'media_ingest', state: 'failed',
      stage: 'failed', progress: 0, errorCode: 'IMPORT_FAILED', ts: now.getTime(),
    }).catch(() => deps.logger.warn('Could not publish failed ingest state', { jobId: job.jobId }));
  }
  throw error;
}
