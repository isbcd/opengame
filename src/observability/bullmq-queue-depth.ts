export interface BullMqQueueCollectorTarget {
  readonly name: string;
  getJobCounts(...types: string[]): Promise<Record<string, number>>;
  getWaiting(start?: number, end?: number): Promise<Array<{ timestamp?: number } | undefined>>;
  getPrioritized?(start?: number, end?: number): Promise<Array<{ timestamp?: number } | undefined>>;
}

const TRACKED_STATES = ['waiting', 'active', 'delayed', 'failed', 'prioritized'] as const;
const SAMPLE_SIZE = 16;

export async function collectBullMqQueueDepth(
  queues: readonly BullMqQueueCollectorTarget[],
  options: { nowMs?: number; timeoutMs?: number; normalizeQueue: (name: string) => string; setCount: (queue: string, state: string, value: number) => void; setOldest: (queue: string, value: number) => void },
): Promise<void> {
  const nowMs = options.nowMs ?? Date.now();
  const timeoutMs = options.timeoutMs ?? 2_000;
  const withTimeout = <T>(promise: Promise<T>) => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
  await Promise.all(queues.map(async (queue) => {
    const label = options.normalizeQueue(queue.name);
    try {
      const [counts, [waiting, prioritized]] = await withTimeout(Promise.all([
        queue.getJobCounts(...TRACKED_STATES),
        Promise.all([queue.getWaiting(0, 0), queue.getPrioritized?.(0, SAMPLE_SIZE - 1) ?? Promise.resolve([])]),
      ]));
      for (const state of TRACKED_STATES) {
        const count = counts[state];
        options.setCount(label, state, typeof count === 'number' && Number.isFinite(count) ? count : 0);
      }
      const oldest = [waiting[0]?.timestamp, ...prioritized.map((job) => job?.timestamp)]
        .filter((timestamp): timestamp is number => typeof timestamp === 'number' && Number.isFinite(timestamp))
        .reduce<number | undefined>((value, timestamp) => value === undefined ? timestamp : Math.min(value, timestamp), undefined);
      options.setOldest(label, oldest === undefined ? 0 : Math.max(0, (nowMs - oldest) / 1000));
    } catch { // fail-open: keep /metrics available on Redis errors.
    }
  }));
}
