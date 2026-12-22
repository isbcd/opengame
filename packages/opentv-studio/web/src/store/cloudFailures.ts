import type { WorkflowJob } from '@shared/types';
import { mediaLimitMessage } from '../../../../../packages/opentv-shared/media-limit.ts';
import type { CloudJob } from '../api/cloudJobs.ts';
import { cloudEn, cloudZh } from '../i18n/cloud.ts';
import type { Locale } from '../i18n/locale.ts';

export const nodeKey = (project: string | null, canvas: string | null, node: string) =>
  JSON.stringify([project, canvas, node]);

// The list is newest first, including on servers that omit runCreatedAt.
export function latestNodeJobs(jobs: WorkflowJob[]) {
  const latest = new Map<string, WorkflowJob>();
  for (const job of jobs) {
    if (!job.nodeId) continue;
    const key = nodeKey(job.projectId, job.canvasId, job.nodeId);
    if (!latest.has(key)) latest.set(key, job);
  }
  return latest;
}

export function failureMessage(job: CloudJob, locale: Locale) {
  const zh = locale === 'zh-CN';
  const copy = zh ? cloudZh : cloudEn;
  const code = typeof job.errorCode === 'string' ? job.errorCode.toUpperCase() : undefined;
  const limit = mediaLimitMessage(code?.toLowerCase(), zh);
  if (limit) return copy.failureReason(limit);
  switch (code) {
    case 'MISSING_UPSTREAM_CANVAS':
    case 'EDITOR_CANVAS_NOT_FOUND': return copy.failureReason(copy.missingCanvas);
    case 'MISSING_UPSTREAM_ASSET':
    case 'UPSTREAM_ASSET_NOT_FOUND':
    case 'EDITOR_NO_VIDEO_CLIPS':
    case 'EDITOR_MISSING_UPSTREAM_MEDIA': return copy.failureReason(copy.missingAsset);
    case 'QUOTE_INVALID': return copy.failureReason(copy.quoteExpired);
    case 'MEMBERSHIP_REVOKED': return copy.failureReason(copy.accessLost);
    case 'AUTH_EXPIRED':
    case 'SESSION_EXPIRED': return copy.failureReason(copy.sessionExpired);
    case 'MEDIA_WORKER_UNAVAILABLE':
    case 'MEDIA_STITCH_ENQUEUE_FAILED':
    case 'MEDIA_STITCH_FAILED': return copy.failureReason(copy.stitchFailed);
    case 'UPSTREAM_MEDIA_UPLOAD_FAILED': return copy.failureReason(copy.uploadFailed);
    case 'UPSTREAM_HTTP_429': return copy.failureReason(mediaLimitMessage('rate_limited', zh)!);
    default: return copy.generationFailed;
  }
}

// The jobs menu discards older terminal jobs. Keep the latest outcome per node
// separately so a large canvas cannot lose failure strips as other jobs finish.
export function cloudFailures(workspace: string, signal: AbortSignal,
  notify: (jobs: CloudJob[]) => boolean | undefined) {
  const key = JSON.stringify(['opentv-run-notices', workspace]);
  const pending = new Map<string, CloudJob[]>();
  const seen = new Map<string, { time: number; notified: boolean }>();
  const recent = 10 * 60_000;
  try {
    for (const [id, record] of JSON.parse(sessionStorage.getItem(key) ?? '[]')) {
      if (record?.time > Date.now() - recent) seen.set(id, record);
    }
  } catch { /* Storage is optional. */ }
  function remember(id: string, notified: boolean) {
    seen.delete(id);
    seen.set(id, { time: Date.now(), notified });
    try {
      sessionStorage.setItem(key, JSON.stringify([...seen].slice(-500)));
    } catch { /* In-memory deduplication remains available. */ }
  }
  const timers = new Set<ReturnType<typeof setTimeout>>();
  signal.addEventListener('abort', () => timers.forEach(clearTimeout), { once: true });

  const deferred = new Map<string, CloudJob[]>();
  function deliver(run: string, jobs: CloudJob[]) {
    const result = notify(jobs);
    if (result === undefined) deferred.set(run, jobs);
    else {
      deferred.delete(run);
      if (result) remember(run, true);
    }
  }

  function receive(previous: CloudJob | undefined, job: CloudJob, live: boolean) {
    if (signal.aborted || !job.runId || !job.nodeId) return false;
    if (previous?.id === job.id && previous.finishedAt) return false;
    if (previous?.runCreatedAt && job.runCreatedAt && previous.runCreatedAt > job.runCreatedAt) return false;
    const run = job.runId;
    const recorded = seen.get(run);
    if (!job.finishedAt) {
      if (!recorded) remember(run, false);
      return true;
    }
    if (job.status !== 'error' || job.cloudStatus === 'skipped_upstream_failed' || recorded?.notified) return true;
    if (!live && !recorded && !(Date.parse(job.runCreatedAt ?? '') >= Date.now() - recent)) return true;

    const batch = pending.get(run) ?? deferred.get(run);
    if (batch) batch.push(job);
    else {
      pending.set(run, [job]);
      const timer = setTimeout(() => {
        timers.delete(timer);
        const jobs = pending.get(run)!;
        pending.delete(run);
        deliver(run, jobs);
      }, 200);
      timers.add(timer);
    }
    return true;
  }
  return Object.assign(receive, {
    revisit() {
      if (!signal.aborted) for (const [run, jobs] of deferred) deliver(run, jobs);
    },
  });
}
