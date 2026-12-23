import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { WorkflowJob } from '../../opentv-shared/types.ts';
import { normalizeCloudStitchJob, pollCloudStitch } from '../web/src/api/cloudJobs.ts';
import { ApiError } from '../web/src/api/job-poll.ts';

describe('OpenTV cloud stitch job lifecycle normalization', () => {
  it('backfills startedAt and finishedAt when cloud stitch status omits timestamps', () => {
    const fallbackStart = '2026-12-23T09:00:00.000Z';
    const doneAt = '2026-12-23T09:01:30.000Z';

    const running = normalizeCloudStitchJob(
      {
        id: 'stitch-1',
        projectId: 'p-1',
        canvasId: 'c-1',
        kind: 'stitch',
        status: 'running',
        progress: 50,
      },
      { startedAt: fallbackStart, nodeId: 'editor-1' },
      doneAt,
    );
    assert.equal(running.startedAt, fallbackStart);
    assert.equal(running.finishedAt, undefined);
    assert.equal(running.cancellable, true);
    assert.equal(running.nodeId, 'editor-1');

    const completed = normalizeCloudStitchJob(
      {
        id: 'stitch-1',
        projectId: 'p-1',
        canvasId: 'c-1',
        kind: 'stitch',
        status: 'completed',
        progress: 100,
      },
      { startedAt: fallbackStart, nodeId: 'editor-1' },
      doneAt,
    );
    assert.equal(completed.startedAt, fallbackStart);
    assert.equal(completed.finishedAt, doneAt);
    assert.equal(completed.cancellable, false);

    const failed = normalizeCloudStitchJob(
      {
        id: 'stitch-2',
        projectId: 'p-1',
        canvasId: 'c-1',
        kind: 'stitch',
        status: 'error',
        progress: 0,
        error: 'Cloud stitch job failed',
      },
      { startedAt: fallbackStart, nodeId: 'editor-1' },
      doneAt,
    );
    assert.equal(failed.startedAt, fallbackStart);
    assert.equal(failed.finishedAt, doneAt);
    assert.equal(failed.cancellable, false);
  });

  it('preserves server-supplied timestamps and sorts safely alongside existing terminal jobs', () => {
    const priorJob: WorkflowJob = {
      id: 'node-1',
      projectId: 'p-1',
      canvasId: 'c-1',
      nodeId: 'v-1',
      kind: 'node',
      status: 'completed',
      progress: 100,
      startedAt: '2026-12-23T08:55:00.000Z',
      finishedAt: '2026-12-23T08:56:00.000Z',
    };
    const stitchDone = normalizeCloudStitchJob(
      {
        id: 'stitch-3',
        projectId: 'p-1',
        canvasId: 'c-1',
        nodeId: 'editor-1',
        kind: 'stitch',
        status: 'completed',
        progress: 100,
        startedAt: '2026-12-23T09:00:00.000Z',
        finishedAt: '2026-12-23T09:02:00.000Z',
      },
      { startedAt: '2026-12-23T08:59:59.000Z' },
    );

    const sorted = [priorJob, stitchDone].sort((a, b) =>
      (b.finishedAt ?? b.startedAt ?? '').localeCompare(a.finishedAt ?? a.startedAt ?? ''),
    );
    assert.deepEqual(sorted.map(j => j.id), ['stitch-3', 'node-1']);
  });

  it('retries transient 5xx stitch polls and settles orphaned jobs on terminal failure or timeout', async () => {
    const initial: WorkflowJob = {
      id: 'stitch-poll-1',
      projectId: 'p-1',
      canvasId: 'c-1',
      nodeId: 'editor-1',
      kind: 'stitch',
      status: 'queued',
      progress: 10,
      startedAt: '2026-12-23T09:00:00.000Z',
    };

    // 1. Transient 502 recovers on the next poll
    let attempts = 0;
    const reportedSuccess: WorkflowJob[] = [];
    const res = await pollCloudStitch(
      async <T>() => {
        attempts += 1;
        if (attempts === 1) throw new ApiError('Bad Gateway', 502);
        return {
          job: { id: initial.id, projectId: initial.projectId, canvasId: initial.canvasId, kind: 'stitch', status: 'completed', progress: 100 },
          asset: { id: initial.id, projectId: initial.projectId, relativePath: `${initial.id}.mp4`, name: `${initial.id}.mp4`, kind: 'video', createdAt: '2026-12-23T09:01:00.000Z' },
        } as T;
      },
      '/projects/p-1/canvases/c-1/stitch/stitch-poll-1',
      initial,
      { intervalMs: 5, reportJob: job => reportedSuccess.push(job) },
    );
    assert.equal(attempts, 2);
    assert.equal(res.job.status, 'completed');
    assert.ok(res.job.finishedAt);
    assert.equal(reportedSuccess.at(-1)?.finishedAt, res.job.finishedAt);

    // 2. 404 expires the job so workbench exits rendering
    let expiredFlag = false;
    await assert.rejects(
      () =>
        pollCloudStitch(
          async () => {
            throw new ApiError('Not Found', 404);
          },
          '/projects/p-1/canvases/c-1/stitch/stitch-poll-1',
          initial,
          { intervalMs: 5, reportJob: (_job, expired) => { expiredFlag = Boolean(expired); } },
        ),
      /Not Found/,
    );
    assert.equal(expiredFlag, true);

    // 3. Exhausted transient errors report a terminal error job with finishedAt
    const reportedFail: WorkflowJob[] = [];
    await assert.rejects(
      () =>
        pollCloudStitch(
          async () => {
            throw new ApiError('Service Unavailable', 503);
          },
          '/projects/p-1/canvases/c-1/stitch/stitch-poll-1',
          initial,
          { intervalMs: 2, maxTransientFailures: 1, reportJob: job => reportedFail.push(job) },
        ),
      /Service Unavailable/,
    );
    assert.equal(reportedFail.at(-1)?.status, 'error');
    assert.ok(reportedFail.at(-1)?.finishedAt);

    // 4. Timeout settles the job as terminal error with finishedAt
    const reportedTimeout: WorkflowJob[] = [];
    await assert.rejects(
      () =>
        pollCloudStitch(
          async <T>() => ({
            job: { id: initial.id, projectId: initial.projectId, canvasId: initial.canvasId, kind: 'stitch', status: 'running', progress: 50 },
          } as T),
          '/projects/p-1/canvases/c-1/stitch/stitch-poll-1',
          initial,
          { intervalMs: 5, timeoutMs: 12, reportJob: job => reportedTimeout.push(job) },
        ),
      /Cloud stitch timed out/,
    );
    assert.equal(reportedTimeout.at(-1)?.status, 'error');
    assert.ok(reportedTimeout.at(-1)?.finishedAt);
  });
});
