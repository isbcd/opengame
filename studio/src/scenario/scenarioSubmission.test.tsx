// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetAccountSummaryCacheForTest } from '../motion/AccountSettings';
import { chatHydration, hydrationCases } from '../motion/chatHydrationTestHarness';
import { bindChatAccount } from '../motion/chatOwner';
import { setPrivateSwrIdentity } from '../motion/swrCache';
import { setCachedCloudDisklessMode, setCloudAuthHint } from '../utils/cloudRuntime';
import { ScenarioWorkspace } from './ScenarioWorkspace';
import { clearScenarioListCache } from './scenarioClient';
import { makeBaseRun, mountStep, setFieldValue } from './steps/stepTestHelpers';

vi.mock('../motion/useMediaCatalog', () => {
  const catalog = {
    models: [{ id: 'fal:flux', provider: 'fal', label: 'Flux', modality: 'image', mode: 'text-to-image' }],
    status: { providers: [{ id: 'fal', available: true, configured: true, enabled: true }], routes: {}, capabilities: [] },
  };
  return { useMediaCatalog: () => ({ catalog }) };
});

let unmount: (() => Promise<void>) | undefined;

beforeEach(() => {
  clearScenarioListCache();
  resetAccountSummaryCacheForTest();
  setCachedCloudDisklessMode(true);
});

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  act(() => {
    setCachedCloudDisklessMode(null);
    resetAccountSummaryCacheForTest();
    setPrivateSwrIdentity(null);
  });
  vi.restoreAllMocks();
});

const entries = ['media', 'quick', 'history', 'output'] as const;
type Entry = typeof entries[number];

async function openGeneration(entry: Entry, draft = false) {
  const stepId = entry === 'quick' ? 'brief' : 'product-images';
  const mounted = await mountStep(
    <ScenarioWorkspace scenarioId="black-friday" runId={draft ? null : run.id} stepId={stepId} mode="manual"
      active onRoute={vi.fn()} onExplore={vi.fn()} onOpenHub={vi.fn()} onOpenDesignProject={vi.fn()}
      onOpenMotionProject={vi.fn()} onOpenModelHub={vi.fn()} onOpenBlackFriday={vi.fn()}
      onOpenTemplateLibrary={vi.fn()} onOpenStudioScene={vi.fn()} onOpenProviders={vi.fn()} onOpenMcp={vi.fn()} />,
  );
  unmount = mounted.unmount;
  const button = (name: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === name)!;
  if (entry !== 'media') {
    const tool = entry === 'quick' ? 'agent' : entry;
    await act(async () => document.querySelector<HTMLButtonElement>(`[data-card-tool="${tool}"]`)!.click());
  }
  if (entry === 'quick') await act(async () => button('Generate media').click());
  if (entry === 'quick' || entry === 'media') {
    const field = document.querySelector<HTMLTextAreaElement>(entry === 'quick' ? '#quick-gen-prompt-brief' : '#media-prompt-product-images')!;
    await act(async () => setFieldValue(field, 'Tote photo'));
  }
  const submit = entry === 'history' || entry === 'output' ? button('Retry') : button('Generate');
  expect(submit.disabled).toBe(false);
  return (afterClick?: () => void) => act(async () => {
    submit.click();
    afterClick?.();
  });
}

const run = makeBaseRun('black-friday', {
  steps: { 'product-images': {
    activeIterationId: 'failed',
    iterations: [{ id: 'failed', number: 1, createdAt: 1, inputs: [], outputs: [], source: 'generated', prompt: 'Tote photo',
      job: { jobId: 'job', state: 'failed', modality: 'image', model: 'fal:flux' } }],
  } },
});

function serve(read: () => Promise<Response>, write: (command: string, init: RequestInit) => Promise<Response>) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (String(input).includes('/account/summary')) return read();
    const scenario = JSON.parse(String(init?.body ?? '{}')).arguments?.scenario;
    if (['generate', 'create'].includes(scenario?.command)) return write(scenario.command, init!);
    return Response.json({ runs: [], run, models: [], status: { providers: [] } });
  });
}

for (const entry of entries) {
  it.each(hydrationCases)(entry + ' generation during $stage hydration ($change)', async testCase => {
    const hydration = chatHydration(testCase);
    const next = structuredClone(run);
    const step = next.steps[entry === 'quick' ? 'brief' : 'product-images'];
    const previousCount = step.iterations.length;
    next.revision++;
    step.iterations.push({ ...run.steps['product-images'].iterations[0], id: 'accepted', number: previousCount + 1 });
    const write = vi.fn((_command: string, init: RequestInit) => hydration.post(init, () => Response.json({ run: next })));
    serve(hydration.read, write);
    const click = await openGeneration(entry);
    await click();
    expect(hydration.read).toHaveBeenCalledOnce();
    await hydration.finish();
    expect(write).toHaveBeenCalledOnce();
    expect(document.body.textContent).not.toContain('The active workspace changed.');
    expect(document.body.textContent?.includes('Generation started')).toBe(testCase.change === 'same');
    const versions = document.querySelector('[data-card-tool="history"] .om-scenario-card-tool-count');
    expect(Number(versions?.textContent ?? 0)).toBe(previousCount + Number(testCase.change === 'same'));
    if (hydration.rejected) {
      expect(document.body.textContent).toContain(testCase.change === 'user' ? 'signed in as Second' : 'Your workspace changed');
    }
  });
}

it.each(hydrationCases)('creates a draft before generating during $stage hydration ($change)', async testCase => {
  const hydration = chatHydration(testCase);
  const calls: string[] = [];
  serve(hydration.read, async (command, init) => {
    calls.push(command);
    if (command === 'create') return hydration.post(init, () => Response.json({ run }));
    expect(new Headers(init.headers).get('x-studio-draft-user-id')).toBe('first');
    expect(new Headers(init.headers).get('x-studio-draft-workspace-id')).toBe('shared');
    return Response.json({ run });
  });
  const click = await openGeneration('media', true);
  await click();
  expect(hydration.read).toHaveBeenCalledOnce();
  await hydration.finish();
  expect(calls).toEqual(testCase.change === 'same' ? ['create', 'generate'] : ['create']);
  expect(document.body.textContent).not.toContain('The active workspace changed.');
  expect(document.body.textContent?.includes('Generation started')).toBe(testCase.change === 'same');
});

it('keeps the edited prompt without submitting when identity cannot be confirmed', async () => {
  const write = vi.fn(async () => Response.json({ run }));
  serve(async () => Response.json({}), write);
  const click = await openGeneration('media');
  await click();
  expect(write).not.toHaveBeenCalled();
  expect(document.querySelector<HTMLTextAreaElement>('#media-prompt-product-images')?.value).toBe('Tote photo');
  expect(document.body.textContent).toContain('Could not update account');
});

it.each(entries)('%s offers the current user only on another explicit click', async entry => {
  const owners: (string | null)[] = [];
  const read = async () => Response.json({ authenticated: true, user: { id: 'first' }, activeWorkspace: { id: 'shared' } });
  serve(read, async (_command, init) => {
    owners.push(new Headers(init.headers).get('x-studio-draft-user-id'));
    if (owners.length === 1) return Response.json({
      code: 'DRAFT_OWNER_MISMATCH', current: { user: 'second', label: 'Second', workspace: 'shared' },
    }, { status: 409 });
    return Response.json({ run });
  });
  const click = await openGeneration(entry);
  await click();
  expect(owners).toEqual(['first']);
  expect(document.body.textContent).toContain('signed in as Second');
  await click();
  expect(owners).toEqual(['first', 'second']);
});

it.each(['SCENARIO_CONFLICT', 'SERVICE_BUSY'])('preserves a %s response without offering account recovery', async code => {
  const read = async () => Response.json({ authenticated: true, user: { id: 'first' }, activeWorkspace: { id: 'shared' } });
  serve(read, async () => Response.json({ error: code + ': temporarily unavailable', current: { label: 'Second' } }, { status: 409 }));
  const click = await openGeneration('media');
  await click();
  expect(document.body.textContent).toContain(code === 'SCENARIO_CONFLICT' ? 'This workflow changed elsewhere' : 'temporarily unavailable');
  expect(document.body.textContent).not.toContain('signed in as Second');
});

it('does not publish a late success after switching away and back', async () => {
  const hydration = chatHydration({ stage: 'response', change: 'user' });
  serve(hydration.read, async (_, init) => hydration.post(init, () => Response.json({ run })));
  const click = await openGeneration('media');
  await click();
  expect(hydration.read).toHaveBeenCalledOnce();
  await hydration.finish({ switchBack: true });
  expect(document.body.textContent).not.toMatch(/Generation started|active workspace changed|failed to start/);
});

function publish(userId: string, workspaceId = 'shared') {
  bindChatAccount({ userId, state: 'signed-in', consoleUrl: '', activeWorkspace: {
    id: workspaceId, slug: workspaceId, name: workspaceId, role: 'owner',
  } });
  setPrivateSwrIdentity({ userId, workspaceId });
}

it.each(['user', 'workspace'])('captures the click before ensureRun yields to a %s change', async change => {
  publish('first');
  const write = vi.fn(async () => Response.json({
    code: change === 'user' ? 'DRAFT_OWNER_MISMATCH' : 'DRAFT_WORKSPACE_MISMATCH',
    current: { user: 'second', workspace: 'next', label: 'Second' },
  }, { status: 409 }));
  const headers: Headers[] = [];
  serve(vi.fn(), async (_, init) => {
    headers.push(new Headers(init.headers));
    return write();
  });
  const click = await openGeneration('media');
  await click(() => change === 'user' ? publish('second') : publish('first', 'next'));
  expect(write).toHaveBeenCalledOnce();
  expect(headers[0].get('x-studio-draft-user-id')).toBe('first');
  expect(headers[0].get('x-studio-draft-workspace-id')).toBe('shared');
  expect(document.body.textContent).toContain(change === 'user' ? 'signed in as Second' : 'Your workspace changed');
});

it.each(['renewal', 'sign-out', 'guest', 'local'])('handles %s while generating', async change => {
  if (change === 'guest') setCloudAuthHint('guest');
  else if (change === 'local') setCachedCloudDisklessMode(false);
  else publish('first');
  const response = Promise.withResolvers<Response>();
  const headers: Headers[] = [];
  serve(vi.fn(), async (_, init) => {
    headers.push(new Headers(init.headers));
    return response.promise;
  });
  const click = await openGeneration('media');
  await click(() => {
    if (change === 'guest') publish('first');
  });
  expect(headers).toHaveLength(1);
  expect(headers[0].get('x-studio-draft-user-id')).toBe(change === 'local' ? null : 'first');
  await act(async () => {
    if (change === 'sign-out') {
      bindChatAccount(null);
      setPrivateSwrIdentity(null);
    }
    if (change === 'renewal' || change === 'sign-out') publish('first');
    response.resolve(Response.json({ run }));
  });
  expect(document.body.textContent).not.toContain('The active workspace changed.');
  expect(document.body.textContent?.includes('Generation started')).toBe(change !== 'sign-out');
});

it('does not refresh the old workflow under a new account on a late version conflict', async () => {
  publish('first');
  const response = Promise.withResolvers<Response>();
  serve(vi.fn(), async () => response.promise);
  const click = await openGeneration('media');
  await click();
  vi.mocked(fetch).mockClear();
  await act(async () => {
    publish('second');
    response.resolve(Response.json({ code: 'SCENARIO_CONFLICT', error: 'Version mismatch' }, { status: 409 }));
  });
  const reads = vi.mocked(fetch).mock.calls.filter(([, init]) => JSON.parse(String(init?.body ?? '{}')).arguments?.scenario?.command === 'get');
  expect(reads).toHaveLength(0);
  expect(document.body.textContent).not.toContain('Showing the latest version');
});
