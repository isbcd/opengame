import { once } from 'node:events';
import type { Job, JobsOptions, Queue } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import type { Database } from '../db/client.ts';
import { jobs } from '../db/schema/jobs.ts';
import { createLogger } from './logger.ts';
import { RedisReplyLost } from './redis-client.ts';

// These dispatches follow a committed job row. Their callers roll back receipts,
// tickets or reservations on definite rejection. A lost response is not rejection.
const durableJobs = new Set([
  'generate_media', 'resume_generation', 'retry_save_generation', 'export_render',
  'freeze_frame', 'loudness_normalize', 'upload_commit', 'url_fetch',
]);

type Admission = {
  db?: Database;
  client: Redis;
  queue: Queue;
  name: string;
  data: object;
  options: JobsOptions;
};

async function inspectAdmission(
  { db, client, queue }: Admission, id: string, workspaceId: string, jobId: string, signal: AbortSignal,
) {
  if (client.status !== 'ready') await once(client, 'ready', { signal });
  const socket = client.stream;
  const [existing, row, info] = await Promise.all([
    queue.getJob(id),
    db?.select({
      state: jobs.state, kind: jobs.kind, remoteId: jobs.remoteId, claim: jobs.claimToken,
      started: jobs.startedAt, deleted: jobs.deletedAt,
    }).from(jobs).where(and(eq(jobs.workspaceId, workspaceId), eq(jobs.id, jobId))).limit(1).then(rows => rows[0]),
    client.info('replication'),
  ]);
  return { existing, row, socket, primary: /^role:master\r?$/m.test(info) };
}

export async function addQueueJob(input: Admission): Promise<Job | undefined> {
  const { queue, name, data, options, client } = input;
  const add = () => queue.add(name, data, options);
  if (!durableJobs.has(name) || !options.jobId ||
      !('workspaceId' in data) || typeof data.workspaceId !== 'string' ||
      !('jobId' in data) || typeof data.jobId !== 'string') return add();

  // A pending add may still reach Redis. Never repair it on a local timeout.
  const timeout = new Error('Queue admission is still pending');
  let pendingTimer: NodeJS.Timeout | undefined;
  let canRepair: boolean;
  try {
    return await Promise.race([
      add(),
      new Promise<never>((_, reject) => {
        pendingTimer = setTimeout(() => reject(timeout), 10_000);
      }),
    ]);
  } catch (error) {
    canRepair = error instanceof RedisReplyLost;
    if (!canRepair && error !== timeout) throw error;
  } finally {
    clearTimeout(pendingTimer);
  }

  // Bound the lookup and any single repair. Never schedule a write from a late lookup.
  const controller = new AbortController();
  const deadline = new Promise<undefined>(resolve => {
    controller.signal.addEventListener('abort', () => resolve(undefined), { once: true });
  });
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const result = await Promise.race([
      inspectAdmission(input, options.jobId, data.workspaceId, data.jobId, controller.signal), deadline,
    ]);
    if (result?.existing) return result.existing;
    const row = result?.row;
    // Only initial generation has a tested durable claim fence after queue retention expires.
    if (canRepair && name === 'generate_media' && options.jobId === data.jobId && row?.kind === 'media_generate' &&
        row.state === 'queued' && !row.remoteId && !row.claim && !row.started && !row.deleted &&
        result?.primary && client.stream === result.socket && client.status === 'ready') {
      return await Promise.race([add(), deadline]);
    }
  } catch {
    createLogger().warn('Queue admission check failed. Preserving the durable job.', { name });
  } finally {
    clearTimeout(timer);
  }
  return undefined;
}
