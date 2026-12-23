// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The asset service: what each request answers, in order.
const service = vi.hoisted(() => ({ answers: [] as Array<() => unknown>, calls: [] as Array<Record<string, unknown>> }));
vi.mock('../assetClient', () => ({
  assetRequest: vi.fn(async (args: Record<string, unknown>) => {
    service.calls.push(args);
    const next = service.answers.shift();
    if (!next) throw new Error('unexpected request ' + String(args.action));
    return next();
  }),
}));
vi.mock('../gatewayClient', () => ({ loadGateway: vi.fn() }));
const { drawPicture, resumePicture, recoverPicture, HeroDrawError } = await import('./heroDrawing');

const model = { id: 'account:image', provider: 'account', modelId: 'image', mode: 'text-to-image' } as never;
const job = (state: string, extra: Record<string, unknown> = {}) => ({ job: { id: 'job-1', state, ...extra } });

describe('a picture job is never submitted twice', () => {
  beforeEach(() => {
    service.answers = []; service.calls = [];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Blob(['png']))));
  });

  it('keeps the job when checking on it fails, and a retry waits on that job', async () => {
    service.answers.push(() => job('running'), () => { throw new Error('network down'); });
    const error = await drawPicture(model, 'a', {}).catch(caught => caught);
    expect(error).toBeInstanceOf(HeroDrawError);
    expect(error.runningJobId).toBe('job-1');
    service.answers.push(() => job('completed', { libraryAssets: [{ assetId: 'a1', versionId: 'v1' }] }));
    const picture = await resumePicture(error.runningJobId);
    expect(picture.saved).toEqual({ assetId: 'a1', versionId: 'v1' });
    expect(service.calls.map(call => call.action)).toEqual(['generate', 'status', 'status']);
  }, 10000);

  it('saves a produced but unsaved picture with retry_save, not another generation', async () => {
    service.answers.push(() => job('failed', { savePending: true, error: 'disk' }));
    const error = await drawPicture(model, 'a', {}).catch(caught => caught);
    expect(error.unsavedJobId).toBe('job-1');
    expect(error.retrySafe).toBe(false);
    service.answers.push(() => job('completed', { libraryAssets: [{ assetId: 'a1', versionId: 'v1' }] }));
    await recoverPicture(error.unsavedJobId);
    expect(service.calls.map(call => call.action)).toEqual(['generate', 'retry_save']);
  });

  it('keeps a finished picture when reading it back fails, so a retry reads it again', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network down'); }));
    service.answers.push(() => job('completed', { libraryAssets: [{ assetId: 'a1', versionId: 'v1' }] }));
    const error = await drawPicture(model, 'a', {}).catch(caught => caught);
    expect(error.reason).toBe('unreadable');
    expect(error.saved).toEqual({ assetId: 'a1', versionId: 'v1' });
  });

  it('treats a job cancelled with its picture still unsaved as unsaved, so a retry saves it', async () => {
    service.answers.push(() => job('cancelled', { savePending: true }));
    const error = await drawPicture(model, 'a', {}).catch(caught => caught);
    expect(error.reason).toBe('failed');
    expect(error.unsavedJobId).toBe('job-1');
  });

  it('allows a redraw only when the provider confirmed nothing was produced', async () => {
    service.answers.push(() => job('failed', { remoteTerminal: true, retryable: true }));
    const error = await drawPicture(model, 'a', {}).catch(caught => caught);
    expect(error.retrySafe).toBe(true);
  });
});

it('binds generation, polling, saving and file reads to the original drawing', async () => {
  const { assetRequest } = await import('../assetClient');
  const submission = { binding: { owner: { user: 'alice', workspace: 'space' } } };
  const saved = { assetId: 'a1', versionId: 'v1' };
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response('png'));
  vi.stubGlobal('fetch', fetch);
  vi.mocked(assetRequest).mockClear();
  service.answers = [() => job('running'), ...Array.from({ length: 3 }, () => () => job('completed', { libraryAssets: [saved] }))];
  await drawPicture(model, 'hero', { submission });
  await resumePicture('job-1', { submission });
  await recoverPicture('job-1', { submission });
  expect(vi.mocked(assetRequest).mock.calls.map(([args]) => args.action)).toEqual(['generate', 'status', 'status', 'retry_save']);
  for (const [, owner] of vi.mocked(assetRequest).mock.calls) expect(owner).toBe(submission);
  for (const [, init] of fetch.mock.calls) expect(new Headers(init?.headers).get('x-studio-draft-user-id')).toBe('alice');
}, 10000);

it('refreshes only the read-only model setup when first confirmation invalidates the catalog', async () => {
  const { loadGateway } = await import('../gatewayClient');
  const { heroDrawSetup } = await import('./heroDrawing');
  vi.mocked(loadGateway).mockRejectedValueOnce(new DOMException('Account confirmed', 'AbortError'))
    .mockResolvedValueOnce({ status: { providers: [], routes: {} }, models: [] } as never);
  await expect(heroDrawSetup()).resolves.toMatchObject({ model: undefined });
  expect(loadGateway).toHaveBeenCalledTimes(2);
});
