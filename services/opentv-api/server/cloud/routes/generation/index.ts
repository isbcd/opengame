import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { Pool } from 'pg';
import { digest } from '../../auth/amr.ts';
import { resolveSessionSecret, type CloudEnv } from '../../auth/session.ts';
import { runtime } from '../../runtime.ts';
import { InvalidGraph } from '../../workers/gen/plan.ts';
import { channel, jobView, transport, type JobView, type Transport } from '../../workers/gen/queue.ts';
import { readRecordedJobFailure, recordJobFailure, sanitizeFailureText } from '../adapt/jobs.ts';
import { extractAdaptJobError, type AdaptJobFailure } from '../adapt/store.ts';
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

const MAX_ADAPT_DIAGNOSTIC_DOCS = 100;

function extractAdaptFailuresForJobs(
  sourceText: string | null | undefined,
  targetJobIds: ReadonlySet<string>,
  out: Map<string, AdaptJobFailure>,
): void {
  if (!sourceText || !sourceText.startsWith('{"version":1,')) return;
  try {
    const doc = JSON.parse(sourceText) as {
      jobErrors?: Record<string, AdaptJobFailure>;
      lastError?: AdaptJobFailure;
      runs?: Record<string, { error?: AdaptJobFailure }>;
    };
    const recordIfTarget = (entry: AdaptJobFailure | undefined, keyId?: string) => {
      if (!entry || typeof entry.code !== 'string' || typeof entry.message !== 'string') return;
      const id = keyId ?? entry.jobId;
      if (id && targetJobIds.has(id) && !out.has(id)) {
        out.set(id, entry);
      }
    };
    if (doc.jobErrors && typeof doc.jobErrors === 'object') {
      for (const [jid, entry] of Object.entries(doc.jobErrors)) {
        recordIfTarget(entry, jid);
      }
    }
    recordIfTarget(doc.lastError);
    if (doc.runs && typeof doc.runs === 'object') {
      for (const run of Object.values(doc.runs)) {
        recordIfTarget(run?.error);
      }
    }
  } catch {
    // Ignore malformed legacy documents.
  }
}

async function resolveFailedAdaptDiagnosticsBatch(
  db: Pool,
  workspaceId: string,
  jobIds: readonly string[],
): Promise<Map<string, FailedJobDiagnostics>> {
  const resolved = new Map<string, FailedJobDiagnostics>();
  const uncached: string[] = [];
  for (const jobId of jobIds) {
    const cached = readRecordedJobFailure(workspaceId, jobId);
    if (cached) {
      resolved.set(jobId, { errorCode: cached.code, error: cached.message, message: cached.message });
    } else {
      uncached.push(jobId);
    }
  }
  if (!uncached.length) return resolved;

  const targetSet = new Set(uncached);
  try {
    // Single bounded scan per request ordered by most recent adapt run so recent failures are never truncated.
    const { rows } = await db.query<{ source_text: string | null }>(
      `SELECT s.source_text
       FROM tv_adapt_sources s
       LEFT JOIN (
         SELECT workspace_id, source_id, MAX(created_at) AS latest_at
         FROM tv_adapt_runs
         WHERE workspace_id = $1
         GROUP BY workspace_id, source_id
       ) r ON r.workspace_id = s.workspace_id AND r.source_id = s.source_id
       WHERE s.workspace_id = $1 AND s.source_text IS NOT NULL
         AND EXISTS (SELECT 1 FROM unnest($2::text[]) AS jid WHERE strpos(s.source_text, jid) > 0)
       ORDER BY r.latest_at DESC NULLS LAST, s.source_id DESC
       LIMIT $3`,
      [workspaceId, uncached, MAX_ADAPT_DIAGNOSTIC_DOCS],
    );
    const extracted = new Map<string, AdaptJobFailure>();
    for (const row of rows) {
      extractAdaptFailuresForJobs(row.source_text, targetSet, extracted);
      if (extracted.size >= targetSet.size) break;
    }
    for (const [jid, persisted] of extracted) {
      recordJobFailure(workspaceId, jid, persisted);
      resolved.set(jid, { errorCode: persisted.code, error: persisted.message, message: persisted.message });
    }
  } catch {
    // fail-open: fallback to sanitized default diagnostics when adapt source lookup is unavailable
  }
  return resolved;
}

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
  if (projectId === 'adapt-studio') {
    try {
      const { rows } = await db.query<{ source_text: string | null }>(
        `SELECT source_text FROM tv_adapt_sources
         WHERE workspace_id = $1 AND source_text IS NOT NULL AND strpos(source_text, $2) > 0
         LIMIT 1`,
        [workspaceId, jobId],
      );
      const persisted = extractAdaptJobError(rows[0]?.source_text, jobId);
      if (persisted) {
        recordJobFailure(workspaceId, jobId, persisted);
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
      console.error('[opentv-generation-dispatch-failed]', {
        workspaceId: actor.workspaceId,
        projectId: c.req.param('project'),
        canvasId: c.req.param('canvas'),
        ...(raw ? { detail: raw } : {}),
      });
      const message = 'Generation service temporarily unavailable. / 生成服务暂时不可用，请稍后重试。';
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
    const failedAdaptJobIds = rows
      .filter(row => row.status === 'failed' && row.projectId === 'adapt-studio')
      .map(row => row.id);
    const adaptDiagByJob = failedAdaptJobIds.length
      ? await resolveFailedAdaptDiagnosticsBatch(db, workspaceId, failedAdaptJobIds)
      : new Map<string, FailedJobDiagnostics>();
    const enriched = rows.map(row => {
      if (row.status !== 'failed') return row;
      const diag = row.projectId === 'adapt-studio'
        ? (adaptDiagByJob.get(row.id) ?? DEFAULT_FAILED_JOB_DIAGNOSTICS)
        : DEFAULT_FAILED_JOB_DIAGNOSTICS;
      return { ...row, ...diag };
    });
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
    const { rows } = await db.query<{ job_id: string; run_id: string; status: string; project_id: string | null }>(
      `SELECT j.job_id, j.run_id, j.status, r.project_id
       FROM tv_jobs j
       LEFT JOIN tv_dag_runs r ON r.workspace_id = j.workspace_id AND r.run_id = j.run_id
       WHERE j.workspace_id = $1 AND j.job_id = $2`,
      [workspaceId, c.req.param('id')]);
    if (!rows.length) return c.notFound();
    const { project_id: projectId, ...row } = rows[0];
    if (row.status !== 'failed') return c.json(row);
    const diag = await resolveFailedJobDiagnostics(db, workspaceId, row.job_id, projectId ?? undefined);
    return c.json({ ...row, ...diag });
  });
}
