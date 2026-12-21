import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { Pool } from 'pg';
import { digest } from '../../auth/amr.ts';
import { resolveSessionSecret, type CloudEnv } from '../../auth/session.ts';
import { runtime } from '../../runtime.ts';
import { InvalidGraph } from '../../workers/gen/plan.ts';
import { channel, jobView, transport, type JobView, type Transport } from '../../workers/gen/queue.ts';
import { readRecordedJobFailure, sanitizeFailureText } from '../adapt/jobs.ts';
import { extractAdaptJobError } from '../adapt/store.ts';
import { cancel, start } from './runs.ts';

export interface GenerationRoutesOptions {
  /** Maximum lifetime of an SSE connection before emitting a graceful reconnect event (default 60s). */
  readonly sseMaxLifetimeMs?: number;
  /** Interval between SSE keepalive comments (default 15s). */
  readonly sseHeartbeatMs?: number;
}

interface FailedJobDiagnostics {
  errorCode: string;
  error: string;
  message: string;
}

const DEFAULT_FAILED_JOB_DIAGNOSTICS: FailedJobDiagnostics = {
  errorCode: 'JOB_EXECUTION_FAILED',
  error: 'Generation job failed. Please check parameters and retry. / 生成任务执行失败，请检查配置后重试。',
  message: 'Generation job failed. Please check parameters and retry. / 生成任务执行失败，请检查配置后重试。',
};

async function resolveFailedJobDiagnostics(
  db: Pool,
  workspaceId: string,
  jobId: string,
  projectId?: string,
): Promise<FailedJobDiagnostics> {
  const cached = readRecordedJobFailure(workspaceId, jobId);
  if (cached) {
    return { errorCode: cached.code, error: cached.message, message: cached.message };
  }
  if (!projectId || projectId === 'adapt-studio') {
    try {
      const { rows } = await db.query<{ source_text: string | null }>(
        `SELECT source_text FROM tv_adapt_sources
         WHERE workspace_id = $1 AND source_text IS NOT NULL AND strpos(source_text, $2) > 0
         LIMIT 1`,
        [workspaceId, jobId],
      );
      const persisted = extractAdaptJobError(rows[0]?.source_text, jobId);
      if (persisted) {
        return { errorCode: persisted.code, error: persisted.message, message: persisted.message };
      }
    } catch {
      // fail-open: fallback to sanitized default diagnostics when adapt source lookup is unavailable
    }
  }
  return DEFAULT_FAILED_JOB_DIAGNOSTICS;
}

export function generation(db: Pool, connection?: Transport, options: GenerationRoutesOptions = {}) {
  const sseMaxLifetimeMs = options.sseMaxLifetimeMs ?? 60000;
  const sseHeartbeatMs = options.sseHeartbeatMs ?? 15000;

  // The shared router mounts generation(db). Defer opening Redis until the first use.
  function bus() {
    if (!connection) {
      connection = transport(runtime(process).env);
      const opened = connection;
      process.once('SIGTERM', () => opened.close());
    }
    return connection;
  }
  const app = new Hono<CloudEnv>();
  const canvas = '/projects/:project/canvases/:canvas';
  app.on('POST', [canvas + '/run', canvas + '/nodes/:node/run'], async c => {
    const actor = c.get('actor');
    const cookie = resolveSessionSecret(c);
    if (!cookie || !actor.writable) return c.body(null, 403);
    try {
      const body = await c.req.json<{ quoteId?: string; quoteConfirmationId?: string; revision?: string }>();
      const quoteId = body?.quoteId ?? body?.quoteConfirmationId;
      if (typeof quoteId !== 'string' || !quoteId) return c.json({ error: 'Quote confirmation required' }, 402);
      const result = await start(db, bus(), actor, {
        project: c.req.param('project')!, canvas: c.req.param('canvas')!, node: c.req.param('node'),
        quoteId, revision: body.revision, sessionHash: digest(cookie),
      });
      if (!result.jobs) return c.json(result, result.code);
      const { id: jobId, runId } = result.jobs[0];
      return c.json({ jobId, runId, jobs: result.jobs }, 202);
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof InvalidGraph) {
        const message = 'Invalid generation input. / 生成参数无效。';
        return c.json({ error: message, errorCode: 'INVALID_GENERATION_INPUT', message }, 422);
      }
      const raw = error instanceof Error ? sanitizeFailureText(error.message) : '';
      const message = raw
        ? `Generation dispatch failed: ${raw} / 生成任务提交失败`
        : 'Generation service temporarily unavailable. / 生成服务暂时不可用，请稍后重试。';
      return c.json({ error: message, errorCode: 'GENERATION_DISPATCH_FAILED', message }, 503);
    }
  });
  app.get('/events', async c => {
    if (c.req.method === 'HEAD') return c.body(null);
    const prefix = channel(c.get('actor').workspaceId);
    const project = c.req.query('projectId');
    const subscriber = bus().client.duplicate();
    return streamSSE(c, async stream => {
      const { promise, resolve } = Promise.withResolvers<void>();
      let expired = false;
      let aborted = false;
      stream.onAbort(() => {
        aborted = true;
        resolve();
      });
      subscriber.on('error', resolve);
      subscriber.on('pmessage', (_pattern, topic, message) => {
        if (topic.startsWith(prefix) && (!project || topic === prefix + 'proj:' + project)) {
          void stream.writeSSE({ data: message });
        }
      });
      // Bound membership lifetime even on idle streams. Emit a graceful reconnect event
      // before closing so clients refresh the OIDC session without reporting a network drop.
      const expiry = setTimeout(() => {
        expired = true;
        resolve();
      }, sseMaxLifetimeMs);
      const heartbeat = setInterval(() => void stream.write(': keepalive\n\n'), sseHeartbeatMs);
      try {
        await subscriber.psubscribe(prefix + '*');
        await stream.write(': connected\n\n');
        await promise;
        if (expired && !aborted) {
          await stream.writeSSE({
            event: 'reconnect',
            data: JSON.stringify({ type: 'reconnect', reason: 'session_refresh', retryMs: 1000 }),
            retry: 1000,
          });
        }
      } finally {
        clearTimeout(expiry);
        clearInterval(heartbeat);
        subscriber.disconnect();
      }
    });
  });
  app.get('/jobs', async c => {
    const workspaceId = c.get('actor').workspaceId;
    const { rows } = await db.query<JobView>(jobView + ` AND ($2::text IS NULL OR r.project_id=$2)
      AND ($3::text IS NULL OR j.run_id=$3) ORDER BY r.created_at DESC, j.job_id LIMIT 500`,
      [workspaceId, c.req.query('projectId'), c.req.query('runId')]);
    const enriched = await Promise.all(
      rows.map(async row => {
        if (row.status !== 'failed') return row;
        const diag = await resolveFailedJobDiagnostics(db, workspaceId, row.id, row.projectId);
        return { ...row, ...diag };
      }),
    );
    return c.json(enriched);
  });
  app.post('/jobs/:id/cancel', async c => {
    const actor = c.get('actor');
    if (!actor.writable) return c.body(null, 403);
    const job = await cancel(db, bus(), actor.workspaceId, c.req.param('id'));
    return job ? c.json(job) : c.notFound();
  });
  app.get('/jobs/:id', async c => {
    const workspaceId = c.get('actor').workspaceId;
    const { rows } = await db.query<JobView>(jobView + ' AND j.job_id=$2', [workspaceId, c.req.param('id')]);
    if (!rows.length) return c.notFound();
    const row = rows[0];
    if (row.status !== 'failed') return c.json(row);
    const diag = await resolveFailedJobDiagnostics(db, workspaceId, row.id, row.projectId);
    return c.json({ ...row, ...diag });
  });
  return app.get('/:id', async c => {
    const workspaceId = c.get('actor').workspaceId;
    const { rows } = await db.query<{ job_id: string; run_id: string; status: string }>(
      'SELECT job_id, run_id, status FROM tv_jobs WHERE workspace_id = $1 AND job_id = $2',
      [workspaceId, c.req.param('id')]);
    if (!rows.length) return c.notFound();
    const row = rows[0];
    if (row.status !== 'failed') return c.json(row);
    const diag = await resolveFailedJobDiagnostics(db, workspaceId, row.job_id);
    return c.json({ ...row, ...diag });
  });
}
