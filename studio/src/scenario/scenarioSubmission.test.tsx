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

function mismatch(change: 'user' | 'workspace') {
  return Response.json({
    code: change === 'user' ? 'DRAFT_OWNER_MISMATCH' : 'DRAFT_WORKSPACE_MISMATCH',
    current: { user: change === 'user' ? 'second' : 'first', workspace: change === 'user' ? 'shared' : 'other', label: 'Second' },
  }, { status: 409 });
}

function owner(init: RequestInit) {
  const headers = new Headers(init.headers);
  return [headers.get('x-studio-draft-user-id'), headers.get('x-studio-draft-workspace-id')];
}

for (const change of ['user', 'workspace'] as const) {
  it.each([...entries, 'draft'] as const)('%s keeps an existing draft with its original ' + change, async entry => {
    publish('first');
    const sent: unknown[] = [];
    let switchedBack = false;
    serve(vi.fn(), async (command, init) => {
      if (command === 'create') return Response.json({ run });
      sent.push([...owner(init), JSON.parse(String(init.body)).arguments.scenario.runId]);
      return switchedBack ? Response.json({ run }) : mismatch(change);
    });
    const click = await openGeneration(entry === 'draft' ? 'media' : entry, entry === 'draft');
    await click();
    expect(sent).toEqual([['first', 'shared', run.id]]);
    expect.soft(document.body.textContent).toContain(change === 'user' ? 'signed in as Second' : 'Your workspace changed');
    expect.soft(document.body.textContent).toContain('Switch back to the original ' + (change === 'user' ? 'account' : 'workspace'));
    expect.soft(document.body.textContent).toContain('start a new draft');
    expect.soft(document.body.textContent).not.toContain('charge its credits');
    await act(async () => change === 'user' ? publish('second') : publish('first', 'other'));
    await click();
    expect(sent).toEqual([['first', 'shared', run.id], ['first', 'shared', run.id]]);
    switchedBack = true;
    await act(async () => publish('first'));
    await click();
    expect(document.body.textContent).toContain('Generation started');
    expect(sent.at(-1)).toEqual(['first', 'shared', run.id]);
  });

  it('accepts a new ' + change + ' only after a rejected create and another manual click', async () => {
    publish('first');
    const sent: unknown[] = [];
    serve(vi.fn(), async (command, init) => {
      sent.push([command, ...owner(init)]);
      return sent.length === 1 ? mismatch(change) : Response.json({ run });
    });
    const click = await openGeneration('media', true);
    await click();
    expect(sent).toEqual([['create', 'first', 'shared']]);
    expect(document.body.textContent).toContain(change === 'user' ? 'Sending again will use this account' : 'Sending again will use the current workspace');
    await click();
    const target = change === 'user' ? ['second', 'shared'] : ['first', 'other'];
    expect(sent.slice(1)).toEqual([['create', ...target], ['generate', ...target]]);
    expect(document.body.textContent).toContain('Generation started');
  });
}

async function selectNewDraft() {
  await act(async () => document.querySelector<HTMLButtonElement>('[data-scenario-run-switcher]')!.click());
  const newDraft = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.trim() === 'New draft')!;
  await act(async () => newDraft.click());
}

it.each(['user', 'workspace'] as const)('can start a blank draft from the draft menu after a %s conflict', async change => {
  publish('first');
  const next = { ...makeBaseRun('black-friday'), id: '22222222-2222-4222-8222-222222222222' };
  const writes: Record<string, unknown>[] = [];
  serve(vi.fn(), async (_, init) => {
    writes.push({ ...JSON.parse(String(init.body)).arguments.scenario, owner: owner(init) });
    return writes.length === 1 ? mismatch(change) : Response.json({ run: next });
  });
  const click = await openGeneration('media');
  await click();
  await selectNewDraft();
  expect(writes.map(write => write.command)).toEqual(['generate', 'create']);
  const target = change === 'user' ? ['second', 'shared'] : ['first', 'other'];
  expect(writes[1].owner).toEqual(target);
  expect(writes[1]).not.toHaveProperty('brief');
  expect(document.querySelector('[data-run-id]')?.getAttribute('data-run-id')).toBe(next.id);
  const field = document.querySelector<HTMLTextAreaElement>('#media-prompt-product-images')!;
  expect(field.value).not.toBe('Tote photo');
  await act(async () => setFieldValue(field, 'Fresh prompt'));
  const generate = [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Generate')!;
  await act(async () => generate.click());
  expect(writes[2]).toMatchObject({ command: 'generate', runId: next.id, prompt: 'Fresh prompt', owner: target });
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

async function retryHistory(id = 'failed') {
  const button = document.querySelector<HTMLButtonElement>(`[data-iteration-id="${id}"] .om-scenario-iter-error button`)!;
  await act(async () => button.click());
}

function observeFocus() {
  const listeners = vi.spyOn(window, 'addEventListener');
  return async () => {
    const focus = listeners.mock.calls.find(([name]) => name === 'focus')![1];
    await act(async () => {
      if (typeof focus === 'function') focus(new Event('focus'));
      else focus.handleEvent(new Event('focus'));
    });
  };
}

it.each(['failed', 'missing', 'truncated'])('reconciles history responses after focus (%s)', async outcome => {
  const confirmed = outcome === 'failed';
  publish('first');
  const shown = structuredClone(run);
  const iterations = shown.steps['product-images'].iterations;
  iterations.push({ ...iterations[0], id: 'other', number: 2 });
  const requests: { requestId: string; expectedRevision: number }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    const args = JSON.parse(String(init?.body ?? '{}')).arguments?.scenario;
    if (args?.command === 'generate') {
      requests.push(args);
      if (requests.length === 1) {
        shown.revision++;
        if (outcome === 'truncated') return new Response('{"run":', { status: 200 });
        if (confirmed) iterations.push({ ...iterations[0], id: 'receipt', number: 3, requestId: args.requestId });
        throw new TypeError('Response lost');
      }
    }
    return Response.json({ runs: [], run: shown, models: [], status: { providers: [] } });
  });
  const refreshTab = observeFocus();
  await openGeneration('history');
  await retryHistory();
  await refreshTab();
  expect(requests).toHaveLength(1);
  await retryHistory('other');
  await retryHistory();
  await retryHistory();
  expect(requests).toHaveLength(4);
  const [lost, independent, replay, fresh] = requests;
  expect(independent.requestId).not.toBe(lost.requestId);
  expect(independent.expectedRevision).toBe(2);
  if (confirmed) {
    expect(replay.requestId).not.toBe(lost.requestId);
    expect(replay.expectedRevision).toBe(2);
  } else {
    expect(replay).toEqual(lost);
  }
  expect(fresh.requestId).not.toBe(replay.requestId);
  expect(fresh.expectedRevision).toBe(2);
});

it.each(['running', 'queued'] as const)('blocks another retry until the %s job fails', async state => {
  publish('first');
  const shown = structuredClone(run);
  const items = shown.steps['product-images'].iterations;
  const ids: string[] = [];
  const refreshTab = observeFocus();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    const args = JSON.parse(String(init?.body ?? '{}')).arguments?.scenario;
    if (args?.command === 'generate') {
      ids.push(args.requestId);
      if (ids.length === 1) {
        shown.revision++;
        items.push({ ...items[0], id: 'receipt', number: 2, requestId: args.requestId, job: { ...items[0].job!, state } });
        if (state === 'queued') throw new TypeError('Response lost');
      }
    }
    return Response.json({ runs: [], run: shown, models: [], status: { providers: [] } });
  });
  await openGeneration('history');
  await retryHistory();
  if (state === 'queued') await refreshTab();
  await retryHistory();
  expect(ids).toHaveLength(1);
  expect(document.body.textContent).toContain('Generation is already in progress.');
  items[1].job!.state = 'failed';
  shown.revision++;
  await refreshTab();
  await retryHistory();
  expect(ids).toHaveLength(2);
  expect(ids[1]).not.toBe(ids[0]);
});

it.each(['user', 'workspace', 'busy'] as const)('retries a rejected history action at the refreshed revision after %s', async reason => {
  publish('first');
  const shown = structuredClone(run);
  const writes: { expectedRevision: number; requestId: string }[] = [];
  const refreshTab = observeFocus();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    const args = JSON.parse(String(init?.body ?? '{}')).arguments?.scenario;
    if (args?.command === 'generate') {
      writes.push(args);
      if (writes.length === 1) {
        shown.revision++;
        return reason === 'busy'
          ? Response.json({ error: 'SERVICE_BUSY: temporarily unavailable', applied: false }, { status: 409 })
          : mismatch(reason);
      }
    }
    return Response.json({ runs: [], run: shown, models: [], status: { providers: [] } });
  });
  await openGeneration('history');
  await retryHistory();
  await refreshTab();
  await retryHistory();
  expect(writes.map(write => write.expectedRevision)).toEqual([1, 2]);
  expect(writes[1].requestId).not.toBe(writes[0].requestId);
});

it.each([true, false])('uses the latest account for a new blank draft (published: %s)', async published => {
  publish('first');
  const targets: (string | null)[][] = [];
  const next = { ...makeBaseRun('black-friday'), id: '22222222-2222-4222-8222-222222222222' };
  serve(vi.fn(), async (command, init) => {
    if (command === 'generate') return mismatch('user');
    targets.push(owner(init));
    if (targets.at(-1)![0] !== 'third') return Response.json({
      code: 'DRAFT_OWNER_MISMATCH', current: { user: 'third', workspace: 'new', label: 'Third' },
    }, { status: 409 });
    return Response.json({ run: next });
  });
  const click = await openGeneration('media');
  await click();
  if (published) await act(async () => publish('third', 'new'));
  await selectNewDraft();
  if (!published) {
    expect(targets).toEqual([['second', 'shared']]);
    expect(document.body.textContent).toContain('signed in as Third');
    await selectNewDraft();
  }
  expect(targets.at(-1)).toEqual(['third', 'new']);
  expect(document.querySelector('[data-run-id]')?.getAttribute('data-run-id')).toBe(next.id);
});

it.each(['user', 'workspace'] as const)('keeps unsaved brief edits and asks to switch back after a %s conflict', async change => {
  publish('first');
  serve(vi.fn(), async () => mismatch(change));
  const click = await openGeneration('quick');
  const field = document.querySelector<HTMLInputElement>('#brief-black-friday-productName')!;
  await act(async () => setFieldValue(field, 'Unsaved edit'));
  await click();
  expect(document.body.textContent).toContain('to save your changes');
  expect(document.body.textContent).not.toContain('start a new draft');
  expect(field.value).toBe('Unsaved edit');
});

it('does not issue a second request while a history retry is in flight', async () => {
  publish('first');
  const result = Promise.withResolvers<Response>();
  const generate = vi.fn(() => result.promise);
  serve(vi.fn(), generate);
  await openGeneration('history');
  await retryHistory();
  await retryHistory();
  await act(async () => result.resolve(Response.json({ run })));
  expect(generate).toHaveBeenCalledOnce();
});

it('releases a rejected history request before its background refresh completes', async () => {
  publish('first');
  const refresh = Promise.withResolvers<Response>();
  const writes: number[] = [];
  const shown = structuredClone(run);
  const refreshTab = observeFocus();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    const args = JSON.parse(String(init?.body ?? '{}')).arguments?.scenario;
    if (args?.command === 'get' && writes.length === 2) return refresh.promise;
    if (args?.command === 'generate') {
      writes.push(args.expectedRevision);
      if (writes.length === 1) {
        shown.revision++;
        throw new TypeError('Response lost');
      }
      if (writes.length === 2) return Response.json({ code: 'SCENARIO_CONFLICT' }, { status: 409 });
    }
    return Response.json({ runs: [], run: shown, models: [], status: { providers: [] } });
  });
  await openGeneration('history');
  await retryHistory();
  await refreshTab();
  await retryHistory();
  await retryHistory();
  await act(async () => refresh.resolve(Response.json({ run: shown })));
  expect(writes).toEqual([1, 1, 2]);
});
