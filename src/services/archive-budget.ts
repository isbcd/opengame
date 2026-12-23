import { AsyncLocalStorage } from 'node:async_hooks';
import { PROJECT_ARCHIVE_LIMITS } from '../../shared/project-archive.ts';
import { CloudError } from '../contracts/errors.ts';

type Waiter = { bytes: number; grant: () => void };

export class ArchiveBudget {
  private available: number;
  private readonly waiters: Waiter[] = [];
  private readonly running: number[] = [];
  private readonly timeout: number;
  private readonly activeTimeout: number;

  constructor(capacity: number, timeout = 30_000, activeTimeout = 10 * 60_000) {
    this.activeTimeout = activeTimeout;
    this.available = capacity;
    this.timeout = timeout;
  }

  private drain() {
    while (this.waiters.length) {
      const first = this.waiters[0];
      // A later upload may use spare capacity only if the oldest waiter can
      // still start when the largest current reservation is returned.
      const spare = this.available + Math.max(0, ...this.running) - first.bytes;
      const index = first.bytes <= this.available ? 0
        : this.waiters.findIndex(waiter => waiter.bytes <= Math.min(this.available, spare));
      if (index < 0) break;
      const [next] = this.waiters.splice(index, 1);
      this.available -= next.bytes;
      this.running.push(next.bytes);
      next.grant();
    }
  }

  async run<T>(bytes: number, signal: AbortSignal | undefined, work: (active: AbortSignal) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      };
      const waiter = { bytes, grant: () => { cleanup(); resolve(); } };
      const abort = () => {
        cleanup();
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(signal?.reason ?? new CloudError('SERVICE_UNAVAILABLE', 'Archive processing is busy. Please retry shortly.', {
          status: 503, applied: false, retryable: true,
        }));
        this.drain();
      };
      const timer = setTimeout(abort, this.timeout);
      signal?.addEventListener('abort', abort, { once: true });
      this.waiters.push(waiter);
      this.drain();
    });
    const deadline = new AbortController();
    const active = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    const timer = setTimeout(() => deadline.abort(new CloudError(
      'SERVICE_UNAVAILABLE', 'Archive processing timed out. Retry with the same request ID.',
      { status: 503, applied: 'unknown', retryable: true },
    )), this.activeTimeout);
    try {
      active.throwIfAborted();
      return await work(active);
    } catch (error) {
      active.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
      this.running.splice(this.running.indexOf(bytes), 1);
      this.available += bytes;
      this.drain();
    }
  }
}

// A small compressed body can expand to the full limit. Reserve that amount even
// for unknown lengths and tool calls, leaving room for storage and lint buffers.
const MiB = 1024 * 1024;
const budget = new ArchiveBudget(PROJECT_ARCHIVE_LIMITS.bytes + 16 * MiB);
const current = new AsyncLocalStorage<{ active: boolean; signal?: AbortSignal }>();

export function uploadReservation(request: Request, limit: number) {
  const value = request.headers.get('content-length');
  return value && /^\d+$/.test(value) ? Math.min(limit, Number(value)) : limit;
}

export function withArchiveBudget<T>(work: () => Promise<T>, signal?: AbortSignal, bytes: number = PROJECT_ARCHIVE_LIMITS.bytes): Promise<T> {
  // HTTP acquires before parsing. The same service is also called directly by tools.
  if (current.getStore()?.active) return work();
  return budget.run(Math.max(MiB, bytes), signal, async active => {
    const lease = { active: true, signal: active };
    try {
      return await current.run(lease, work);
    } finally {
      lease.active = false;
    }
  });
}

export function archiveSignal() {
  return current.getStore()?.signal;
}
