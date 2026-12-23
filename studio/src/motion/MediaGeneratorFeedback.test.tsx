// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { chatHydration, hydrationCases } from './chatHydrationTestHarness';
import { clearPrivateSwrCache, setPrivateSwrIdentity } from './swrCache';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { MediaGenerator } from './MediaGenerator';
import { I18nProvider } from '../i18n/I18n';
import { usePlayerStore } from '../player/store/playerStore';
import { TimelineMediaActionError } from '../utils/timelineMediaActionError';
import { StudioSaveHttpError, StudioSaveNetworkError } from '../utils/studioSaveDiagnostics';
import type { GenerationJob, Model } from './gatewayClient';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ''; usePlayerStore.getState().reset(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const model = { id: 'test:model', provider: 'codex', label: 'Test', modality: 'image', supportsImageReference: true } as Model;
const selection = { key: 'image', elementId: 'image', path: 'assets/original.png', src: 'assets/original.png', modality: 'image' as const, label: 'Image' };
const initialJob = { id: 'job', projectId: 'project', model, prompt: 'forest', state: 'completed', updatedAt: 10, reference: { path: selection.path }, assets: [{ path: 'assets/result.png', mimeType: 'image/png' }] } as GenerationJob;
function button(text: string) { return [...document.querySelectorAll('button')].find(item => item.textContent === text)!; }
function messages() { return [...document.querySelectorAll('.hf-toast-surface')].map(item => item.textContent); }
async function mount(options: { action?: () => Promise<void>; job?: GenerationJob; cancel?: () => Promise<Response>; zh?: boolean; account?: Record<string, unknown> } = {}) {
  vi.useFakeTimers();
  usePlayerStore.setState({ timelineProjectId: 'project' });
  const state = { jobs: [options.job ?? initialJob], projectId: 'project', failStatus: false };
  const action = vi.fn(options.action ?? (async () => {}));
  const fetcher = vi.fn(async (url: string) => {
    if (url.includes('models/capabilities')) return Response.json({ providers: [{ id: 'codex', available: true }], routes: {} });
    if (url.includes('/models?')) return Response.json({ models: [model], nextOffset: null });
    if (url.includes('project/status')) { if (state.failStatus) throw new TypeError('Failed to fetch'); return Response.json({ projectId: state.projectId }); }
    if (url.includes('settings/account')) return Response.json(options.account ?? { state: 'signed-in', plan: 'free', billingUnavailable: false });
    if (url.endsWith('/cancel')) return options.cancel ? options.cancel() : Response.json({ job: { ...state.jobs[0], state: 'cancelled', updatedAt: 20 } });
    if (url.includes('/generations?')) return Response.json({ jobs: state.jobs });
    throw new Error(`Unexpected ${url}`);
  });
  vi.stubGlobal('fetch', fetcher);
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(<I18nProvider initialLocale={options.zh ? 'zh-CN' : 'en'}><MediaGenerator request={{ id: 'request', intent: 'edit', selection, prompt: 'forest', target: { projectId: 'project', compositionId: 'main', place: action, replace: action, importFiles: async () => {}, currentPlacement: () => ({ start: 0, duration: 3, track: 0 }) } }} onClose={() => {}} onSettings={() => {}} /></I18nProvider>));
  return { action, state, fetcher };
}
it.each(hydrationCases)('publishes only the original generator result during $stage hydration ($change)', async test => {
  await mount();
  setCachedCloudDisklessMode(true);
  try {
    const page = chatHydration(test);
    const accepted = vi.fn(() => Response.json({ job: { ...initialJob, id: 'new', prompt: 'accepted' } }));
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.includes('/account/summary')) return page.read();
      if (url.endsWith('/models/generate')) return page.post(init, accepted);
      return Response.json({ jobs: [] });
    });
    await act(async () => button('Generate').click());
    await page.finish();
    expect(accepted).toHaveBeenCalledTimes(page.rejected ? 0 : 1);
    expect(Boolean(document.querySelector('span[title="accepted"]'))).toBe(test.change === 'same');
    expect(Boolean(document.querySelector('.motion-generator > .motion-media-error'))).toBe(page.rejected);
  } finally { setCachedCloudDisklessMode(null); }
});

it('keeps one owner through a serial batch and does not repeat successful items on retry', async () => {
  await mount();
  const capture = vi.spyOn(await import('./chatOwner'), 'captureChatSubmission').mockReturnValue({ binding: { owner: { user: 'first', workspace: 'shared' } } });
  const writes: (string | null)[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (!url.endsWith('/models/generate')) return Response.json({});
    writes.push(new Headers(init?.headers).get('x-studio-draft-user-id'));
    if (writes.length === 2) return Response.json({ code: 'DRAFT_OWNER_MISMATCH', current: { user: 'second', workspace: 'shared', label: 'Second' } }, { status: 409 });
    return Response.json({ job: { ...initialJob, id: 'job-' + writes.length } });
  });
  const count = [...document.querySelectorAll('select')].find(node => node.parentElement?.textContent?.includes('How many'))!;
  await act(async () => { count.value = '3'; count.dispatchEvent(new Event('change', { bubbles: true })); });
  await act(async () => button('Generate').click());
  expect(writes).toEqual(['first', 'first']);
  expect(capture).toHaveBeenCalledOnce();
  expect(document.querySelector('.motion-media-error')?.textContent).toContain('charge its credits');
  act(() => vi.advanceTimersByTime(600));
  await act(async () => button('Generate').click());
  expect(writes).toEqual(['first', 'first', 'second', 'second']);
});

it.each(['lost', 'offline', 'busy', 'back'])('checks the same serial request as the confirmed owner after %s', async failure => {
  await mount();
  const capture = vi.spyOn(await import('./chatOwner'), 'captureChatSubmission')
    .mockReturnValue({ binding: { owner: { user: 'first', workspace: 'shared' } } });
  const writes: { user: string | null; requestId: string; idempotencyKey: string }[] = [];
  const jobs = new Set<string>();
  let session = 'first';
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!url.endsWith('/models/generate')) return Response.json({ jobs: [] });
    const user = new Headers(init.headers).get('x-studio-draft-user-id');
    const body = JSON.parse(String(init.body));
    writes.push({ user, ...body });
    if (writes.length === 2) session = 'second';
    if (session !== user) return Response.json({ code: 'DRAFT_OWNER_MISMATCH',
      current: { user: session, workspace: 'shared', label: session === 'first' ? 'First' : 'Second' } }, { status: 409 });
    if (writes.length === 3 && failure === 'busy') return Response.json({ error: 'Busy' }, { status: 503 });
    if (writes.length === 3 && failure === 'offline') throw new TypeError('Offline');
    jobs.add(body.requestId ?? crypto.randomUUID());
    if (writes.length === 3) throw new TypeError('Lost response');
    return Response.json({ job: { ...initialJob, id: 'job-' + jobs.size } });
  });
  const count = [...document.querySelectorAll('select')].find(node => node.parentElement?.textContent?.includes('How many'))!;
  await act(async () => { count.value = '3'; count.dispatchEvent(new Event('change', { bubbles: true })); });
  const click = async () => act(async () => button('Generate').click());
  const confirm = async () => {
    expect(document.querySelector('.motion-generator > .motion-media-error')?.textContent).toContain('Second');
    act(() => vi.advanceTimersByTime(600));
    await click();
  };
  await click();
  await confirm();
  expect(writes.map(w => w.user)).toEqual(['first', 'first', 'second']);
  if (failure === 'back') session = 'first';
  await confirm();
  if (failure === 'back') {
    expect(writes).toHaveLength(4);
    expect(writes[3].user).toBe('second');
    expect(document.querySelector('.motion-generator > .motion-media-error')?.textContent).toContain('Switch back');
    session = 'second';
    await confirm();
  }
  expect(writes.slice(2).every(w => w.user === 'second')).toBe(true);
  expect(writes.every(w => w.requestId && w.requestId === w.idempotencyKey)).toBe(true);
  expect(writes.slice(2, -1).every(w => JSON.stringify(w) === JSON.stringify(writes[2]))).toBe(true);
  expect(jobs.size).toBe(3);
  expect(capture).toHaveBeenCalledOnce();
});

it('requires a fresh visible step before confirming a serial retry, including after undo', async () => {
  await mount();
  vi.spyOn(await import('./chatOwner'), 'captureChatSubmission').mockReturnValue({ binding: { owner: { user: 'first', workspace: 'shared' } } });
  const writes: (string | null)[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!url.endsWith('/models/generate')) return Response.json({ jobs: [] });
    writes.push(new Headers(init.headers).get('x-studio-draft-user-id'));
    if (writes.length === 1) return Response.json({ code: 'DRAFT_OWNER_MISMATCH',
      current: { user: 'second', workspace: 'shared', label: 'Second' } }, { status: 409 });
    return Response.json({ job: initialJob });
  });
  const click = async () => act(async () => button('Generate').click());
  const edit = async (text: string) => act(async () => {
    const prompt = document.querySelector<HTMLTextAreaElement>('[aria-label="Describe your media"]')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(prompt, text);
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click();
  await click();
  expect(writes).toEqual(['first']);
  act(() => vi.advanceTimersByTime(600));
  await edit('Changed');
  await edit('forest');
  expect(document.body.textContent).not.toContain('Second');
  await click();
  expect(document.body.textContent).toContain('Second');
  expect(writes).toEqual(['first']);
  act(() => vi.advanceTimersByTime(600));
  await click();
  expect(writes).toEqual(['first', 'second']);
});

it.each(['user', 'workspace', 'logout'])('stops the serial batch after a late acceptance across %s and return', async change => {
  const first = { userId: 'first', workspaceId: 'shared' };
  setPrivateSwrIdentity(first);
  try {
    await mount();
    vi.spyOn(await import('./chatOwner'), 'captureChatSubmission').mockReturnValue({ binding: { owner: { user: 'first', workspace: 'shared' } } });
    const keys: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.endsWith('/models/generate')) return Response.json({ jobs: [] });
      keys.push(JSON.parse(String(init.body)).idempotencyKey);
      if (keys.length === 1) {
        if (change === 'logout') clearPrivateSwrCache();
        else setPrivateSwrIdentity(change === 'user' ? { ...first, userId: 'second' } : { ...first, workspaceId: 'next' });
        setPrivateSwrIdentity(first);
      }
      return Response.json({ job: { ...initialJob, id: 'new', prompt: 'late' } });
    });
    const count = [...document.querySelectorAll('select')].find(node => node.parentElement?.textContent?.includes('How many'))!;
    await act(async () => { count.value = '2'; count.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => button('Generate').click());
    expect(keys).toHaveLength(1);
    expect(document.querySelector('span[title="late"], .motion-generator > .motion-media-error')).toBeNull();
    await act(async () => button('Generate').click());
    expect(keys).toEqual([expect.stringMatching(/-0$/), keys[0].slice(0, -1) + '1']);
  } finally { act(() => { setPrivateSwrIdentity(null); }); }
});

const actions = [
  ['Place on timeline', 'Could not place the asset on the timeline.', 'Could not confirm placement. Check the timeline.', 'Return to the original project before placing this asset on the timeline.'],
  ['Replace selected image', 'Could not replace the image.', 'Could not confirm image replacement. Check the timeline.', 'Return to the original project before replacing this image.'],
] as const;
it.each(actions)('reports known failure for %s once without a form error', async (label, message) => {
  const { action } = await mount({ action: async () => { throw new TimelineMediaActionError('failed'); } });
  await act(async () => button(label).click());
  expect(action).toHaveBeenCalledOnce(); expect(messages()).toEqual([message]);
  expect(document.querySelector('.motion-generator > .motion-media-error')).toBeNull();
  expect(button(label).disabled).toBe(false);
});
it.each(actions)('keeps uncertain %s distinct from failure and blocks a duplicate action', async (label, _failure, message) => {
  const { action } = await mount({ action: async () => { throw new StudioSaveNetworkError('Lost response'); } });
  await act(async () => { button(label).click(); button(label).click(); });
  expect(action).toHaveBeenCalledOnce(); expect(messages()).toEqual([message]);
  expect(button('Check the timeline').disabled).toBe(true);
  await act(async () => button('Check the timeline').click());
  expect(action).toHaveBeenCalledOnce(); expect(document.body.textContent).not.toContain('Replaced ·');
});
it.each(actions)('refuses %s from another project without calling its target', async (label, _failure, _unknown, message) => {
  const { state, action } = await mount(); state.projectId = 'another';
  await act(async () => button(label).click());
  expect(action).not.toHaveBeenCalled(); expect(messages()).toEqual([message]);
});
it('reports a preflight read failure as no placement, and a rejected write as no replacement', async () => {
  const { state, action } = await mount({ action: async () => { throw new StudioSaveHttpError('Conflict', 409); } });
  state.failStatus = true;
  await act(async () => button('Place on timeline').click());
  expect(action).not.toHaveBeenCalled(); expect(messages()).toEqual([actions[0][1]]);
  state.failStatus = false;
  await act(async () => button('Replace selected image').click());
  expect(messages()).toEqual([actions[0][1], actions[1][1]]);
});
it('does not duplicate an existing save recovery notice', async () => {
  await mount({ action: async () => { throw new StudioSaveHttpError('Already reported', 409, { alreadyToasted: true }); } });
  await act(async () => button('Place on timeline').click());
  expect(messages()).toEqual([]);
});
it('keeps parameter validation in the form when an independent action fails', async () => {
  await mount({ action: async () => { throw new TimelineMediaActionError('failed'); } });
  await act(async () => {
    const textarea = document.querySelector<HTMLTextAreaElement>('[aria-label="Advanced parameters (JSON)"]')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '[]');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button('Generate').click());
  const error = document.querySelector('.motion-generator > .motion-media-error')!.textContent;
  await act(async () => button('Replace selected image').click());
  expect(document.querySelector('.motion-generator > .motion-media-error')!.textContent).toBe(error);
  expect(messages()).toEqual([actions[1][1]]);
});
it.each(['network', 'malformed'])('does not invent cancellation after a %s failure and recovers through polling', async kind => {
  const { state } = await mount({ job: { ...initialJob, state: 'running', assets: [] }, cancel: async () => { if (kind === 'network') throw new TypeError('Lost response'); return Response.json({}); } });
  await act(async () => button('Cancel').click());
  expect(messages()).toEqual(['Could not confirm cancellation. Check the task status.']);
  expect(document.querySelector('.motion-generation-results')!.textContent).toContain('running');
  expect(document.querySelector('.motion-generator > .motion-media-error')).toBeNull();
  state.jobs = [{ ...initialJob, state: 'cancelled', updatedAt: 20, assets: [] }];
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(document.querySelector('.motion-generation-results')!.textContent).toContain('cancelled');
});
it('uses a completed cancellation response and ignores an older running poll', async () => {
  const { fetcher } = await mount({ job: { ...initialJob, state: 'running', assets: [] }, cancel: async () => Response.json({ job: { ...initialJob, updatedAt: 20 } }) });
  await act(async () => { button('Cancel').click(); button('Cancel').click(); });
  expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/cancel'))).toHaveLength(1);
  expect(messages()).toEqual(['Generation already completed.']);
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(document.querySelector('.motion-generation-results')!.textContent).toContain('completed');
  expect(document.querySelector('.motion-generation-results')!.textContent).not.toContain('cancelled');
  expect(button('Place on timeline')).toBeTruthy();
});
it('shows Chinese action-specific feedback', async () => {
  await mount({ zh: true, action: async () => { throw new TimelineMediaActionError('failed'); } });
  await act(async () => button('替换所选图片').click());
  expect(messages()).toEqual(['未能替换图片。']);
});
it('keeps confirmed cancellation when an older running poll arrives', async () => {
  await mount({ job: { ...initialJob, state: 'running', assets: [] } });
  await act(async () => button('Cancel').click());
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(document.querySelector('.motion-generation-results')!.textContent).toContain('cancelled');
  expect(button('Cancel')).toBeUndefined(); expect(messages()).toEqual([]);
});
it('shows distinct busy-queue retry status in EN and ZH while keeping cancellation available', async () => {
  const busyJob = { ...initialJob, state: 'queued', phase: 'queued_busy', assets: [] } as GenerationJob;
  await mount({ job: busyJob });
  expect(document.querySelector('.motion-generation-results')!.textContent).toContain('Service busy · retrying automatically…');
  expect(button('Cancel')).toBeTruthy();

  act(() => root?.unmount());
  document.body.innerHTML = '';
  await mount({ zh: true, job: busyJob });
  expect(document.querySelector('.motion-generation-results')!.textContent).toContain('服务较忙，正在自动排队重试…');
  expect(button('取消')).toBeTruthy();
});
it('shows plan-concurrency queue copy and non-blocking upgrade prompt for upgradeable plans while suppressing the bar on Pro and preserving cancellation in MediaGenerator', async () => {
  const accountModel = { ...model, id: 'account:happywan-lite', provider: 'account' } as Model;
  const concurrencyQueuedJob = {
    ...initialJob,
    model: accountModel,
    state: 'queued',
    phase: 'queued_busy',
    queueReason: 'concurrency_limit',
    concurrencyLimit: 3,
    assets: [],
  } as GenerationJob;
  await mount({ job: concurrencyQueuedJob, account: { state: 'signed-in', plan: 'free', billingUnavailable: false } });
  expect(document.querySelector('.motion-generation-results')!.textContent).toContain('Queued · waiting for slot…');
  expect(document.querySelector('[data-testid="concurrency-queue-upgrade-bar"]')).not.toBeNull();
  expect(button('Cancel')).toBeTruthy();

  act(() => root?.unmount());
  document.body.innerHTML = '';
  await mount({ zh: true, job: concurrencyQueuedJob, account: { state: 'signed-in', plan: 'free', billingUnavailable: false } });
  expect(document.querySelector('.motion-generation-results')!.textContent).toContain('并发排队中，等待空闲槽位…');
  expect(document.querySelector('[data-testid="concurrency-queue-upgrade-bar"]')).not.toBeNull();
  expect(button('取消')).toBeTruthy();

  act(() => root?.unmount());
  document.body.innerHTML = '';
  await mount({ zh: true, job: concurrencyQueuedJob, account: { state: 'signed-in', plan: 'pro', billingUnavailable: false } });
  expect(document.querySelector('.motion-generation-results')!.textContent).toContain('并发排队中，等待空闲槽位…');
  expect(document.querySelector('[data-testid="concurrency-queue-upgrade-bar"]')).toBeNull();
  expect(button('取消')).toBeTruthy();
});
it('does not claim cancellation when the server still returns a running job', async () => {
  const running = { ...initialJob, state: 'running' as const, assets: [], updatedAt: 20 };
  await mount({ job: running, cancel: async () => Response.json({ job: running }) });
  await act(async () => button('Cancel').click());
  expect(messages()).toEqual(['Could not confirm cancellation. Check the task status.']);
  expect(document.querySelector('.motion-generation-results')!.textContent).toContain('running');
});
