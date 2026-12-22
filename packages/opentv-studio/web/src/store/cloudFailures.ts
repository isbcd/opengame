import type { WorkflowJob } from '@shared/types';
import { mediaLimitMessage } from '../../../../../packages/opentv-shared/media-limit.ts';
import type { JobRow } from '../api/cloudJobs.ts';
import { cloudEn, cloudZh } from '../i18n/cloud.ts';
import type { Locale } from '../i18n/locale.ts';
import { formatUserError } from '../utils/errorDisplay.ts';
import { classifyNodeError } from '../utils/monetization.ts';

type CloudJob = WorkflowJob & Omit<JobRow, 'status'>;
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
  const code = classifyNodeError(job.errorCode) ?? classifyNodeError(job.errorMessage);
  const reason = mediaLimitMessage(code ?? job.errorCode ?? undefined, zh);
  if (reason) return copy.failureReason(reason);
  const raw = job.errorMessage?.trim() || job.errorCode?.trim();
  if (!raw) return copy.generationFailed;
  const translated = formatUserError(raw, locale, { context: 'node', errorCode: code });
  if (translated !== raw) return translated;
  if (!job.errorMessage?.trim() || /^[A-Z0-9_-]+$/i.test(raw) || (zh && !/\p{Script=Han}/u.test(raw))) {
    return copy.generationFailed;
  }
  return copy.failureReason(raw);
}

// The jobs menu discards older terminal jobs. Keep the latest outcome per node
// separately so a large canvas cannot lose failure strips as other jobs finish.
export function cloudFailures(workspace: string, signal: AbortSignal,
  notify: (jobs: CloudJob[]) => boolean) {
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

  return function receive(previous: CloudJob | undefined, job: CloudJob, live: boolean) {
    if (signal.aborted || !job.runId || !job.nodeId) return false;
    if (previous?.id === job.id && previous.finishedAt) return false;
    if (previous?.runCreatedAt && job.runCreatedAt && previous.runCreatedAt > job.runCreatedAt) return false;
    const run = job.runId;
    const recorded = seen.get(run);
    if (!job.finishedAt) {
      if (!recorded) remember(run, false);
      return true;
    }
    if (job.status !== 'error' || job.message === 'skipped_upstream_failed' || recorded?.notified) return true;
    if (!live && !recorded && !(Date.parse(job.runCreatedAt ?? '') >= Date.now() - recent)) return true;

    const batch = pending.get(run);
    if (batch) batch.push(job);
    else {
      pending.set(run, [job]);
      const timer = setTimeout(() => {
        timers.delete(timer);
        const jobs = pending.get(run)!;
        pending.delete(run);
        if (notify(jobs)) remember(run, true);
      }, 200);
      timers.add(timer);
    }
    return true;
  };
}
