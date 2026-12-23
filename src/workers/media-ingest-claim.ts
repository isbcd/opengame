import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { DbExecutor } from '../db/client.ts';
import { queuedDeliveryWhere, renewDeliveryClaim, type RecoverableDelivery } from '../db/queued-delivery.ts';
import { asUpdate } from '../db/helpers.ts';
import { jobs } from '../db/schema/jobs.ts';
import { deterministicUuid } from '../services/shelf-asset-store.ts';
import { uploadStagingKey } from '../infra/storage.ts';
import { jobChannel } from '../infra/redis.ts';
import type { MediaIngestDeps } from './media-ingest.ts';

export class LostIngestClaim extends Error {}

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
    eq(jobs.claimToken, token), eq(jobs.state, 'running'), isNull(jobs.deletedAt), isNull(jobs.terminalAt));
}

// Refresh before staging. In a transaction this also holds the row through publication,
// so cancellation and the stale-claim sweep cannot pass the final ownership check.
export async function checkIngestClaim(db: DbExecutor, job: Identity, token: string) {
  const [owner] = await db.update(jobs).set(asUpdate(jobs, { updatedAt: new Date() }))
    .where(ownsIngest(job, token)).returning({ id: jobs.id });
  if (!owner) throw new LostIngestClaim('COMMAND_CANCELLED');
}

// Keep slow uploads outside the transaction. Only the short server-side copy publishes
// a shared key. Stores without copy support publish from the claim's local buffer.
export async function stageIngestObject(
  deps: MediaIngestDeps, job: Identity, token: string,
  body: Buffer | (() => import('node:stream').Readable), mime: string, bytes: number,
) {
  const { storage } = deps;
  await checkIngestClaim(deps.db, job, token);
  const key = uploadStagingKey(job.workspaceId, deterministicUuid(`ingest:${token}`));
  const content = () => typeof body === 'function' ? body() : body;
  const cleanup = async () => {
    if (storage.copyObject) await storage.deleteObject(key).catch(() =>
      deps.logger.warn('Could not remove ingest staging object', { jobId: job.jobId }));
  };
  if (storage.copyObject) {
    try {
      await storage.putObject(key, content(), mime, bytes);
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
  return {
    cleanup,
    publish: (target: string) => storage.copyObject
      ? storage.copyObject(key, target, mime)
      : storage.putObject(target, content(), mime, bytes),
  };
}

export async function completeIngest(db: DbExecutor, job: Identity, token: string, resultJson: Record<string, unknown>) {
  const now = new Date();
  const [finished] = await db.update(jobs).set(asUpdate(jobs, {
    state: 'completed', stage: 'completed', progress: 100, resultJson, terminalAt: now, updatedAt: now,
  })).where(ownsIngest(job, token)).returning({ id: jobs.id });
  if (!finished) throw new LostIngestClaim('COMMAND_CANCELLED');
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
