import type { GenerationJob } from '../../../shared/gateway';
import { gatewayRequest } from './gatewayClient';
import { hasSavedGeneration } from './assetTasks';

type State = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
type Report = { jobId: string; state: State; seq: number; progress?: number };
type Bridge = { report(input: Report): Promise<{ ok: boolean; data?: null }> };
type Job = GenerationJob & { progress?: number };
type Entry = {
  jobId: string;
  updatedAt: number;
  checkedAt: number;
  revision: number;
  seq: number;
  accepted: boolean;
  sending: boolean;
  latest?: Job;
  sentAt?: number;
  last?: Report;
  timer?: ReturnType<typeof setTimeout>;
};

function bridge() {
  try {
    if (typeof window === 'undefined' || window.top !== window) return;
    const host = (window as Window & { odJobsV1?: Bridge }).odJobsV1;
    if (typeof host?.report === 'function') return host;
  } catch { /* Optional desktop capability. */ }
}

function stateOf(job: Job): State | undefined {
  if (job.savePending && job.state === 'completed') return 'RUNNING';
  switch (job.state) {
    case 'queued': return 'QUEUED';
    case 'running': return 'RUNNING';
    case 'completed': return hasSavedGeneration(job) ? 'SUCCEEDED' : undefined;
    case 'failed': return 'FAILED';
    case 'cancelled': return 'CANCELLED';
  }
}

const heartbeat = 30_000;

function createReporter() {
  const jobs = new Map<string, Entry>();
  const finished = new Set<string>();
  let controller = new AbortController();
  let interval: ReturnType<typeof setInterval> | undefined;
  let refreshing = false;
  let revision = 0;

  function schedule() {
    const needed = document.hidden && navigator.onLine && [...jobs.values()].some(entry => entry.accepted);
    if (needed && interval === undefined) interval = setInterval(() => void refresh(), heartbeat);
    if (!needed) {
      clearInterval(interval);
      interval = undefined;
    }
  }

  function flush(entry: Entry) {
    const job = entry.latest;
    if (!job || entry.sending || entry.timer !== undefined || !navigator.onLine) return;
    const state = stateOf(job);
    if (!state) return;
    const terminal = state !== 'QUEUED' && state !== 'RUNNING';
    const progress = !terminal && !job.savePending && typeof job.progress === 'number'
      && job.progress >= 0 && job.progress < 100 ? job.progress / 100 : undefined;
    const elapsed = Date.now() - (entry.sentAt ?? 0);
    if (entry.last && elapsed < heartbeat && entry.last.state === state && entry.last.progress === progress) return;
    if (entry.sentAt !== undefined && elapsed < 500) {
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        flush(entry);
      }, 500 - elapsed);
      return;
    }
    const host = bridge();
    if (!host) return reset();
    const input: Report = { jobId: entry.jobId, state, seq: entry.seq++ };
    if (progress !== undefined) input.progress = progress;
    entry.latest = undefined;
    entry.sending = true;
    entry.sentAt = Date.now();
    entry.last = input;
    const signal = controller.signal;
    void (async () => {
      let accepted = false;
      try {
        const response = await host.report(input);
        accepted = response?.ok === true && response.data === null;
      } catch { /* A rejected report must never affect generation. */ }
      if (signal.aborted) return;
      entry.sending = false;
      if (!accepted || terminal) {
        clearTimeout(entry.timer);
        jobs.delete(job.id);
        finished.add(job.id);
      } else {
        entry.accepted = true;
        flush(entry);
      }
      schedule();
    })();
  }

  function observe(job: Job, request: number) {
    const entry = jobs.get(job.id);
    if (!entry || !navigator.onLine || job.updatedAt < entry.updatedAt
      || (job.updatedAt === entry.updatedAt && request < entry.revision)) return;
    entry.revision = request;
    entry.checkedAt = Date.now();
    entry.updatedAt = job.updatedAt;
    entry.latest = job;
    flush(entry);
  }

  async function refresh(onlyMissing = false) {
    if (refreshing || !navigator.onLine || !jobs.size) return;
    if (!bridge()) return reset();
    refreshing = true;
    const signal = controller.signal;
    const request = ++revision;
    await Promise.all([...jobs].map(async ([jobId, entry]) => {
      if (document.hidden && !entry.accepted) return;
      if (onlyMissing && Date.now() - entry.checkedAt < heartbeat) return;
      entry.checkedAt = Date.now();
      try {
        // A workspace history page can omit a tracked execution. Read it by ID
        // without invalidating the library caches for a read-only status query.
        const { job } = await gatewayRequest<{ job: Job }>('phase1/call', 'POST', {
          name: 'openmotion_assets_use', arguments: { action: 'status', jobId }, channel: 'gui',
        }, { suppressAuthRecovery: true, signal, timeoutMs: 20_000 });
        if (!signal.aborted && job.id === jobId) observe(job, request);
      } catch (error) {
        // Loss of access revokes tracking. Transient read errors are not job failures.
        const status = (error as { status?: number } | null)?.status;
        if (!signal.aborted && (status === 401 || status === 403)) reset();
      }
    }));
    if (!signal.aborted) refreshing = false;
  }

  function invalidate() {
    controller.abort();
    controller = new AbortController();
    refreshing = false;
    for (const entry of jobs.values()) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
      entry.latest = undefined;
      entry.sending = false;
      entry.last = undefined;
    }
    schedule();
  }

  function reset() {
    invalidate();
    jobs.clear();
    finished.clear();
    schedule();
  }

  function reconnect() {
    invalidate();
    void refresh();
  }

  function visibility() {
    if (!document.hidden) reconnect();
    else schedule();
  }

  window.addEventListener('online', reconnect);
  window.addEventListener('offline', invalidate);
  window.addEventListener('pageshow', reconnect);
  document.addEventListener('visibilitychange', visibility);

  return {
    reset,
    beginPoll() {
      const signal = controller.signal;
      if (!navigator.onLine) return;
      const request = ++revision;
      return (incoming: Job[]) => {
        if (signal.aborted) return;
        for (const job of incoming) observe(job, request);
        if (!document.hidden && [...jobs.values()].some(entry => Date.now() - entry.checkedAt >= heartbeat)) {
          void refresh(true);
        }
      };
    },
    created(job: Job) {
      if ((job.modality !== 'image' && job.modality !== 'video') || job.library?.conversationId
        || (job.state !== 'queued' && job.state !== 'running') || !job.id || finished.has(job.id)) return;
      const jobId = `opengame/${job.modality}/${job.id}`;
      if (jobId.length > 256 || /[\x00-\x1f\x7f]/.test(jobId)) return;
      if (!jobs.has(job.id)) {
        if (jobs.size >= 16 || finished.size + jobs.size >= 512) return;
        jobs.set(job.id, {
          jobId, updatedAt: job.updatedAt, checkedAt: Date.now(), revision,
          seq: 0, accepted: false, sending: false,
        });
      }
      observe(job, ++revision);
    },
    dispose() {
      reset();
      window.removeEventListener('online', reconnect);
      window.removeEventListener('offline', invalidate);
      window.removeEventListener('pageshow', reconnect);
      document.removeEventListener('visibilitychange', visibility);
    },
  };
}

type Reporter = ReturnType<typeof createReporter>;
let shared: Reporter | undefined;
let users = 0;

export function acquireMediaJobReporter() {
  if (!bridge()) return;
  const reporter = shared ??= createReporter();
  users++;
  return {
    reporter,
    release() {
      if (--users === 0) {
        reporter.dispose();
        shared = undefined;
      }
    },
  };
}
