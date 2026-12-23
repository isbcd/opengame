import type { Queue } from 'bullmq';
import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import { validateStableRequestId } from '../../shared/project-validation.ts';
import { QUEUE_NAMES, resumeQueueJobId, retrySaveQueueJobId, type MediaGenerateJobName } from '../contracts/jobs.ts';
import type { Database } from '../db/client.ts';
import { exportIngestRecoveryEnabled, queuedDeliveryWhere } from '../db/queued-delivery.ts';
import { jobs } from '../db/schema/jobs.ts';
import type { Logger } from '../infra/logger.ts';
import { validateMediaGeneratePayload } from '../infra/queues.ts';
import { jobChannel, projectChannel, type RedisEventBus } from '../infra/redis.ts';
import { DEFAULT_GENERATION_LOST_TIMEOUT_MS } from '../services/tracking-reconciliation.ts';
import { failMissingDelivery, restoreDelivery } from './export-ingest-recovery.ts';

export const MEDIA_RECONCILE_BATCH_SIZE = 50;

// Keep the scan on idx_jobs_workspace_active and avoid fetching prompts or outputs.
const columns = {
  state: jobs.state,
  kind: jobs.kind,
  id: jobs.id,
  workspaceId: jobs.workspaceId,
  stage: jobs.stage,
  remoteId: jobs.remoteId,
  savePending: jobs.savePending,
  claimToken: jobs.claimToken,
  resumeRequest: sql<unknown>`${jobs.inputPayload}->'__resumeRequestId'`,
  saveRequest: sql<unknown>`${jobs.resultJson}->'retrySaveRequestId'`,
};
type Candidate = {
  state: string;
  kind: string;
  id: string;
  workspaceId: string;
  stage: string | null;
  remoteId: string | null;
  savePending: boolean;
  claimToken: string | null;
  resumeRequest: unknown;
  saveRequest: unknown;
};

function delivery(row: Candidate): { name: MediaGenerateJobName | 'export_render' | 'media_ingest'; jobId: string } | undefined {
  if (row.kind === 'export_render' || row.kind === 'media_ingest') return { name: row.kind, jobId: row.id };
  if (row.savePending) {
    // Retry-save preserves the failed attempt's claim token as part of its queue ID.
    if (!row.remoteId || row.stage !== 'saving') return;
    return { name: 'retry_save_generation', jobId: retrySaveQueueJobId(row.id, row.claimToken, validateStableRequestId(row.saveRequest)) };
  }
  if (row.claimToken || row.stage === 'saving') return;
  if (row.stage === 'resuming') {
    // Older resume requests did not persist their request ID. Never guess another queue key.
    if (!row.remoteId) return;
    return { name: 'resume_generation', jobId: resumeQueueJobId(row.id, validateStableRequestId(row.resumeRequest)) };
  }
  if (row.remoteId) return { name: 'resume_generation', jobId: row.id };
  if (row.stage === 'queued' || row.stage === 'queued_busy') return { name: 'generate_media', jobId: row.id };
}

// A BullMQ producer may wait indefinitely during failover. Bound each wait, particularly
// while holding a PG row lock. A late add is still fenced by the stable ID and PG claim.
class QueueTimeout extends Error {}

async function bounded<T>(operation: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new QueueTimeout('Media queue unavailable')), 2_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function reconcileMediaQueue(
  db: Database, queue: Queue, logger: Logger, eventBus?: Pick<RedisEventBus, 'publish'>,
) {
  const render = queue.name === QUEUE_NAMES.renderExport;
  const ingest = queue.name === QUEUE_NAMES.mediaIngest;
  if (!render && !ingest && queue.name !== QUEUE_NAMES.mediaGenerate) throw new Error('Unsupported recovery queue');
  const kind = render ? 'export_render' : ingest ? 'media_ingest' : 'media_generate';
  // Exports use the tracking lost threshold (twice the 30-minute export deadline).
  // Allow two 5-minute fetch windows for ingest, below the default 15-minute upload ticket TTL.
  const ageMs = render ? 60 * 60_000 : ingest ? 10 * 60_000 : DEFAULT_GENERATION_LOST_TIMEOUT_MS;
  const counts = { queue: queue.name, failed: 0, scanned: 0, present: 0, unreadable: 0, requeued: 0, skipped: 0, errors: 0 };
  if ((render || ingest) && !exportIngestRecoveryEnabled()) return counts;
  const cursorKey = queue.toKey('reconcile-cursor');
  const eligible = and(
    eq(jobs.kind, kind),
    ingest ? sql`(${jobs.stage} in ('loudness_normalize', 'freeze_frame') or
      (${jobs.stage} in ('queued','probing','downloading') and (${jobs.inputPayload}->>'operation' in ('upload_commit', 'url_fetch')
        or ${jobs.inputPayload}->>'kind' in ('upload_ticket', 'url')
        or ${jobs.inputPayload} = '{}'::jsonb)))` : undefined,
    render || ingest
      ? sql`(${jobs.state} = 'queued' or (${jobs.state} = 'running' and ${jobs.claimToken} is not null and ${jobs.workerId} is not null))`
      : sql`${jobs.state} = 'queued'`,
    isNull(jobs.deletedAt),
    isNull(jobs.terminalAt),
    lt(jobs.updatedAt, new Date(Date.now() - ageMs)),
  );

  try {
    const redis = await bounded(queue.client);
    if (redis.status !== 'ready') throw new Error('Media queue unavailable');
    const cursor = await bounded(redis.get(cursorKey));
    // Share the warning cooldown between workers. Corrupt records are still checked every pass.
    const unreadable = async (row: Candidate) => {
      const key = queue.toKey(`reconcile-warning-${row.id}`);
      if (!await bounded(redis.get(key))) {
        await bounded(redis.set(key, '1', { EX: 3600 }));
        logger.warn('Unreadable media queue record', {
          queue: queue.name, workspaceId: row.workspaceId, jobId: row.id,
        });
      }
      return 'unreadable' as const;
    };
    const resolve = (row: Candidate) => {
      try { return delivery(row); }
      catch { return unreadable(row); }
    };
    const inspect = async (jobId: string, row: Candidate) => {
      try {
        const job = await bounded(queue.getJob(jobId));
        if (job === undefined) return 'missing';
        // A failed claim release can also make an ordinary retry skip and finish.
        // Check the live state again under the row lock before expiring the owner.
        if (row.state === 'running') {
          const state = await bounded(job.getState());
          if (state === 'completed' || state === 'failed') return 'finished';
        }
        return 'present';
      } catch (error) {
        // An isolated hash can be malformed. A timed-out or disconnected queue must stop the page.
        if (error instanceof QueueTimeout || redis.status !== 'ready') throw error;
        await bounded(redis.get(cursorKey));
        return unreadable(row);
      }
    };
    const [workspace, id] = cursor?.split('/') ?? [];
    const rows = await db.select(columns).from(jobs).where(and(
      eligible,
      workspace && id ? sql`(${jobs.workspaceId}, ${jobs.id}) > (${workspace}, ${id})` : undefined,
    )).orderBy(jobs.workspaceId, jobs.id).limit(MEDIA_RECONCILE_BATCH_SIZE);

    for (const row of rows) {
      counts.scanned++;
      const target = await resolve(row);
      if (!target || target === 'unreadable') {
        counts[target === 'unreadable' ? 'unreadable' : 'skipped']++;
        continue;
      }
      // Check the job hash regardless of state, including retained terminal records.
      const initial = await inspect(target.jobId, row);
      if (initial === 'present' || initial === 'unreadable') {
        counts[initial]++;
        continue;
      }
      const result = await db.transaction(async (tx) => {
        const [current] = await tx.select({
          ...columns, projectId: jobs.projectId, workId: jobs.workId, requestId: jobs.requestId,
          versionId: jobs.versionId, revision: jobs.revision,
          inputPayload: render || ingest ? jobs.inputPayload : sql<Record<string, unknown>>`'{}'::jsonb`,
        }).from(jobs).where(and(
          eligible, eq(jobs.workspaceId, row.workspaceId), eq(jobs.id, row.id),
        )).for('update', { skipLocked: true });
        const next = current && await resolve(current);
        if (next === 'unreadable') return next;
        if (!next || next.jobId !== target.jobId || next.name !== target.name) return 'skipped';
        const checked = await inspect(target.jobId, current);
        if (checked === 'present' || checked === 'unreadable') return checked;
        if (current.state !== row.state || current.claimToken !== row.claimToken) return 'skipped';
        if (current.state === 'running') return failMissingDelivery(tx, current);
        if (next.name === 'export_render' || next.name === 'media_ingest') {
          const restored = restoreDelivery(current);
          if (!restored) return failMissingDelivery(tx, current);
          const [claimable] = await tx.select({ id: jobs.id }).from(jobs).where(queuedDeliveryWhere(restored.name, restored.data));
          if (!claimable) return failMissingDelivery(tx, current);
          await bounded(queue.add(restored.name, restored.data, { jobId: current.id, priority: restored.priority }));
          return 'requeued';
        }
        const payload = validateMediaGeneratePayload(next.name, {
          jobId: current.id, workspaceId: current.workspaceId, remoteId: current.remoteId,
        });
        // Explicit user retries can replace terminal entries. Reconciliation must never
        // remove one, so use BullMQ's atomic add-by-ID directly.
        await bounded(queue.add(next.name, payload, {
          jobId: next.jobId, attempts: 1, priority: next.name === 'generate_media' ? 1 : 0,
        }));
        return 'requeued';
      });
      if (typeof result === 'string') counts[result]++;
      else {
        counts.failed++;
        // Notify open progress streams only after committing the failure.
        if (eventBus) {
          const { job, project } = result;
          const notices = [eventBus.publish(jobChannel(job.jobId), job)];
          if (project) notices.push(eventBus.publish(projectChannel(project.workspaceId, project.projectId), project));
          await bounded(Promise.all(notices));
        }
      }
    }

    // Shared keyset pagination advances past healthy jobs even when workers alternate.
    const last = rows.at(-1);
    if (last && rows.length === MEDIA_RECONCILE_BATCH_SIZE) {
      await bounded(redis.set(cursorKey, `${last.workspaceId}/${last.id}`, { EX: 3600 }));
    } else if (cursor) {
      await bounded(redis.del(cursorKey));
    }
  } catch {
    // No error payloads: Redis errors can contain command arguments.
    counts.errors++;
  }
  counts.errors += counts.unreadable;
  if (counts.errors || counts.skipped || counts.failed) logger.warn('Media queue reconciliation incomplete', counts);
  else if (counts.scanned) logger.info('Media queue reconciliation finished', counts);
  return counts;
}
