// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GenerationJob } from '../../../shared/gateway';
import { gatewayRequest } from './gatewayClient';
import { acquireMediaJobReporter } from './mediaJobReporter';

vi.mock('./gatewayClient', () => ({ gatewayRequest: vi.fn() }));
const read = vi.mocked(gatewayRequest);
const report = vi.fn();
const ok = { ok: true, data: null };
const job = (changes: Partial<GenerationJob> = {}) => ({
  id: 'execution', modality: 'image', state: 'running', updatedAt: 1,
  prompt: 'private', progress: 25, ...changes,
} as GenerationJob);
const saved = job({ state: 'completed', updatedAt: 3, libraryAssets: [{ assetId: 'a', versionId: 'v' }] });
let lease: NonNullable<ReturnType<typeof acquireMediaJobReporter>>;
let online: boolean;
let hidden: boolean;
const hide = () => {
  hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
};
const connect = (value: boolean) => {
  online = value;
  window.dispatchEvent(new Event(value ? 'online' : 'offline'));
};

beforeEach(() => {
  vi.useFakeTimers();
  hidden = false;
  online = true;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
  vi.stubGlobal('odJobsV1', { report });
  report.mockReset().mockResolvedValue(ok);
  read.mockReset();
  lease = acquireMediaJobReporter()!;
});
afterEach(() => {
  lease.release();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('does not attach to browsers or legacy clients', () => {
  const listen = vi.spyOn(window, 'addEventListener');
  for (const host of [undefined, {}, { report: 1 }]) {
    vi.stubGlobal('odJobsV1', host);
    expect(acquireMediaJobReporter()).toBeUndefined();
  }
  expect(listen).not.toHaveBeenCalled();
});

it('only registers new direct active image and video executions and projects scalar fields', () => {
  const r = lease.reporter;
  r.beginPoll()!([saved, job()]);
  r.created(saved);
  r.created(job({ modality: 'audio' }));
  r.created(job({ library: { conversationId: 'chat' } as GenerationJob['library'] }));
  r.created(job());
  r.created(job({ id: 'clip', state: 'queued', modality: 'video' }));
  expect(report.mock.calls).toEqual([
    [{ jobId: 'opengame/image/execution', state: 'RUNNING', seq: 0, progress: 0.25 }],
    [{ jobId: 'opengame/video/clip', state: 'QUEUED', seq: 0, progress: 0.25 }],
  ]);
});

it('ignores old snapshots, waits for saving, and locks the terminal state', async () => {
  const r = lease.reporter;
  r.created(job());
  await vi.advanceTimersByTimeAsync(2500);
  r.beginPoll()!([job({ ...saved, updatedAt: 2, savePending: true })]);
  r.beginPoll()!([job({ state: 'failed' })]);
  expect(report.mock.calls.at(-1)?.[0].state).toBe('RUNNING');
  r.beginPoll()!([saved]);
  await vi.advanceTimersByTimeAsync(500);
  r.created(job());
  r.beginPoll()!([saved]);
  expect(report.mock.calls.at(-1)?.[0]).toEqual({ jobId: 'opengame/image/execution', state: 'SUCCEEDED', seq: 2 });
  expect(report).toHaveBeenCalledTimes(3);
});

it.each([() => { throw Error(); }, () => Promise.reject(Error()), () => ({ ok: false }), () => ({ ok: true })])(
  'keeps failed or invalid acknowledgements out of hidden polling', async fail => {
    report.mockImplementation(fail);
    lease.reporter.created(job());
    hide();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).not.toHaveBeenCalled();
  },
);

it('shares one hidden heartbeat and stops after a terminal snapshot', async () => {
  const second = acquireMediaJobReporter()!;
  expect(second.reporter).toBe(lease.reporter);
  second.release();
  read.mockResolvedValueOnce({ job: job() }).mockResolvedValueOnce({ job: saved });
  lease.reporter.created(job());
  hide();
  await vi.advanceTimersByTimeAsync(29_999);
  expect(read).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(1);
  expect(report.mock.calls[1][0].seq).toBe(1);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(report.mock.calls[2][0].state).toBe('SUCCEEDED');
});

it('invalidates pre-offline reads and requires a new snapshot on reconnect', async () => {
  const r = lease.reporter;
  r.created(job());
  await vi.advanceTimersByTimeAsync(500);
  const old = r.beginPoll()!;
  hide();
  connect(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).not.toHaveBeenCalled();
  read.mockResolvedValueOnce({ job: job({ state: 'cancelled', updatedAt: 2 }) });
  connect(true);
  old([saved]);
  expect(report).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(report.mock.calls[1][0].state).toBe('CANCELLED');
});

it('drops pending reads and timers at the account boundary', async () => {
  const r = lease.reporter;
  let finish!: (value: unknown) => void;
  read.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  r.created(job());
  hide();
  await vi.advanceTimersByTimeAsync(30_000);
  const old = r.beginPoll()!;
  r.reset();
  finish({ job: saved });
  old([saved]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledTimes(1);
});

it('recovers executions outside the history page without polling unrelated IDs', async () => {
  const r = lease.reporter;
  r.created(job());
  read.mockResolvedValueOnce({ job: saved });
  await vi.advanceTimersByTimeAsync(30_000);
  r.beginPoll()!([job({ id: 'unrelated' })]);
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0][2]).toMatchObject({ arguments: { action: 'status', jobId: 'execution' } });
  expect(report.mock.calls[1][0].state).toBe('SUCCEEDED');
});

it('ignores a superseded list read with the same server timestamp', async () => {
  const r = lease.reporter;
  const older = r.beginPoll()!;
  r.created(job());
  await vi.advanceTimersByTimeAsync(1000);
  older([job({ state: 'failed' })]);
  expect(report).toHaveBeenCalledTimes(1);
});

it('does not poll before acknowledgement or resurrect a task after a late reply', async () => {
  let accept!: (value: unknown) => void;
  report.mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
  lease.reporter.created(job());
  hide();
  await vi.advanceTimersByTimeAsync(30_000);
  lease.reporter.reset();
  accept(ok);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(read).not.toHaveBeenCalled();
});

it.each([
  ['image', saved, 'SUCCEEDED'],
  ['video', job({ modality: 'video', state: 'failed', updatedAt: 2 }), 'FAILED'],
] as const)('checks the %s job once on focus without resubmitting', async (modality, result, state) => {
  lease.reporter.created(job({ modality }));
  await vi.advanceTimersByTimeAsync(1000);
  read.mockResolvedValue({ job: result });
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(500);
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0][2]).toEqual({
    name: 'openmotion_assets_use', channel: 'gui', arguments: { action: 'status', jobId: 'execution' },
  });
  expect(report.mock.calls.at(-1)?.[0].state).toBe(state);
  expect(read.mock.calls.filter(([, , body]) => JSON.stringify(body).includes('generate'))).toHaveLength(0);
});

it('coalesces online, visible, pageshow and focus and only reads the tracked execution', async () => {
  lease.reporter.created(job());
  hide();
  connect(false);
  await vi.advanceTimersByTimeAsync(1000);
  read.mockResolvedValue({ job: saved });
  connect(true);
  hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('pageshow'));
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(1000);
  expect(read.mock.calls.map(([, , body]) => body)).toEqual([
    { name: 'openmotion_assets_use', channel: 'gui', arguments: { action: 'status', jobId: 'execution' } },
  ]);
  expect(report.mock.calls.at(-1)?.[0].state).toBe('SUCCEEDED');
});

it('keeps the latest snapshot through a missing bridge and deduplicates accepted states', async () => {
  const r = lease.reporter;
  report.mockResolvedValueOnce({ ok: false });
  r.created(job({ state: 'queued' }));
  await vi.advanceTimersByTimeAsync(500);
  vi.stubGlobal('odJobsV1', undefined);
  r.beginPoll()!([job({ updatedAt: 2 })]);
  window.dispatchEvent(new Event('od-jobs-v1-reconcile'));
  vi.stubGlobal('odJobsV1', { report });
  read.mockResolvedValue({ job: job({ updatedAt: 2 }) });
  window.dispatchEvent(new Event('od-jobs-v1-reconcile'));
  await vi.advanceTimersByTimeAsync(600);
  window.dispatchEvent(new Event('od-jobs-v1-reconcile'));
  await vi.advanceTimersByTimeAsync(600);
  expect(report.mock.calls.map(([input]) => input.state)).toEqual(['QUEUED', 'RUNNING']);
  expect(read).toHaveBeenCalledTimes(2);
});

it.each([
  [{ ok: false, error: { retryable: false } }, 1],
  [{ ok: false }, 3],
  [{ ok: true }, 1],
] as const)('limits unsuccessful acknowledgements for %j', async (response, count) => {
  report.mockResolvedValue(response);
  read.mockResolvedValue({ job: job() });
  lease.reporter.created(job());
  for (let i = 0; i < 6; i++) {
    await vi.advanceTimersByTimeAsync(600);
    window.dispatchEvent(new Event('od-jobs-v1-reconcile'));
  }
  await vi.advanceTimersByTimeAsync(600);
  expect(report).toHaveBeenCalledTimes(count);
  expect(read).toHaveBeenCalledTimes(count - 1);
});

it('handles a replacement bridge becoming ready before the previous channel closes', async () => {
  const first = Promise.withResolvers<{ ok: boolean }>();
  report.mockReturnValueOnce(first.promise);
  const r = lease.reporter;
  r.created(job({ state: 'queued' }));
  const replacement = vi.fn().mockResolvedValue(ok);
  vi.stubGlobal('odJobsV1', { report: replacement });
  r.ready();
  r.beginPoll()!([job({ updatedAt: 2 })]);
  first.resolve({ ok: false });
  await vi.advanceTimersByTimeAsync(500);
  expect(replacement).toHaveBeenCalledExactlyOnceWith({
    jobId: 'opengame/image/execution', state: 'RUNNING', progress: 0.25, seq: 1,
  });
  r.beginPoll()!([saved]);
  await vi.advanceTimersByTimeAsync(500);
  expect(replacement).toHaveBeenLastCalledWith({ jobId: 'opengame/image/execution', state: 'SUCCEEDED', seq: 2 });
});

it.each([401, 403])('discards pending retries after status access is denied with %i', async status => {
  report.mockResolvedValueOnce({ ok: false });
  lease.reporter.created(job());
  await vi.advanceTimersByTimeAsync(500);
  read.mockRejectedValueOnce({ status });
  window.dispatchEvent(new Event('od-jobs-v1-reconcile'));
  await vi.advanceTimersByTimeAsync(600);
  lease.reporter.ready();
  lease.reporter.beginPoll()!([saved]);
  expect(report).toHaveBeenCalledTimes(1);
});
