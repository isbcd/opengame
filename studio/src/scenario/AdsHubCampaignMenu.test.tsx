// @vitest-environment happy-dom
import { setPrivateSwrIdentity } from '../motion/swrCache';
import { WorkspaceChromeContext, type WorkspaceChrome } from '../motion/WorkspaceChromeContext';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiUrl } from '../../../shared/api-paths';
import type { ScenarioRun, ScenarioRunSummary } from '../../../shared/scenario-runs';
import { findScenario } from '../../../shared/scenarios';
import { I18nProvider } from '../i18n/I18n';
import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { clearAdsStudioSeed, peekAdsStudioSeed, setAdsStudioSeed } from './adsStudioSeed';
import { ScenarioHub } from './ScenarioHub';
import { ScenarioWorkspace } from './ScenarioWorkspace';
import { clearScenarioListCache } from './scenarioClient';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RUN_ID = '11111111-1111-4111-8111-111111111111';
const PHASE1_CALL_URL = apiUrl('phase1/call');

function makeRun(overrides: Partial<ScenarioRun> = {}): ScenarioRun {
  const scenario = findScenario('black-friday')!;
  const steps: ScenarioRun['steps'] = {};
  for (const step of scenario.steps) {
    steps[step.id] = {
      stepId: step.id,
      status: step.type === 'brief' ? 'in-progress' : 'todo',
      iterations: [],
      activeIterationId: null,
      bindings: {},
      draft: {},
      links: {},
    };
  }
  const now = Date.now();
  return {
    schemaVersion: 1,
    id: RUN_ID,
    scenarioId: 'black-friday',
    title: 'Seed DS-01 Daily Synbiotic',
    locale: 'en',
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    revision: 2,
    brief: { productName: 'Seed DS-01 Daily Synbiotic', pageUrl: 'https://seed.com/daily-synbiotic' },
    activeStepId: 'brief',
    steps,
    pool: [],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  clearScenarioListCache();
  clearAdsStudioSeed();
  safeLocalStorage()?.clear();
  safeSessionStorage()?.clear();
  window.history.replaceState(null, '', '/');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  safeLocalStorage()?.clear();
  safeSessionStorage()?.clear();
  vi.restoreAllMocks();
});

describe('AdsHubCampaignMenu', () => {
  it.each([
    ['account', 'b', 'one', 200, false],
    ['workspace', 'a', 'two', 200, false],
    ['expired', 'a', 'one', 401, false],
    ['degraded', 'a', 'one', 500, true],
    ['same', 'a', 'one', 200, true],
    ['hydration', 'a', 'one', 200, true],
  ] as const)('checks the %s after creating the campaign', async (kind, userId, workspaceId, status, send) => {
    setPrivateSwrIdentity(null);
    if (kind !== 'hydration') setPrivateSwrIdentity({ userId: 'a', workspaceId: 'one' });
    const created = Promise.withResolvers<Response>();
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
      if (String(init?.body).includes('"command":"create"')) { calls++; return created.promise; }
      return jsonResponse({ runs: [], run: makeRun() });
    });
    const openInSuperAgent = vi.fn();
    await act(async () => root.render(<I18nProvider initialLocale="en">
      <WorkspaceChromeContext.Provider value={{ openInSuperAgent } as unknown as WorkspaceChrome}>
        <ScenarioHub category={null} active isMarketingRoute onCategory={vi.fn()} onOpenScenario={vi.fn()} onExplore={vi.fn()} />
      </WorkspaceChromeContext.Provider>
    </I18nProvider>));
    const input = container.querySelector<HTMLTextAreaElement>('.om-sume-composer-input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Campaign brief');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => container.querySelector<HTMLButtonElement>('.om-sume-submit-btn')!.click());
    expect(calls).toBe(1);
    await act(async () => {
      setPrivateSwrIdentity({ userId, workspaceId });
      created.resolve(jsonResponse({ run: makeRun() }, status));
    });
    expect(openInSuperAgent).toHaveBeenCalledTimes(send ? 1 : 0);
    expect(input.value).toBe(send ? '' : 'Campaign brief');
    setPrivateSwrIdentity(null);
  });

  it('omits New campaign kit from AdsHubCampaignMenu and respects startBlank seed when mounting a blank ScenarioWorkspace', async () => {
    const existingRun = makeRun();
    const summary: ScenarioRunSummary = {
      id: RUN_ID,
      scenarioId: 'black-friday',
      title: 'Seed DS-01 Daily Synbiotic',
      createdAt: existingRun.createdAt,
      updatedAt: existingRun.updatedAt,
      archivedAt: null,
      revision: 2,
      activeStepId: 'brief',
      poolCount: 1,
      doneSteps: 1,
      pendingJobs: 0,
    };

    const scenarioCommands: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === PHASE1_CALL_URL) {
        const body = init?.body ? JSON.parse(String(init.body)) as { arguments?: { scenario?: { command?: string } } } : {};
        const command = body.arguments?.scenario?.command;
        if (command) scenarioCommands.push(command);
        if (command === 'list') return jsonResponse({ runs: [summary], nextOffset: null });
        if (command === 'get') return jsonResponse({ run: existingRun });
        return jsonResponse({ runs: [], run: existingRun });
      }
      return jsonResponse({ models: [], status: { providers: [] } });
    });

    const onOpenScenario = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <ScenarioHub
            category={null}
            active
            isMarketingRoute
            onCategory={vi.fn()}
            onOpenScenario={onOpenScenario}
            onExplore={vi.fn()}
          />
        </I18nProvider>,
      );
      await new Promise(resolve => setTimeout(resolve, 40));
    });

    const switcher = container.querySelector<HTMLButtonElement>('[data-hub-campaign-switcher]')!;
    expect(switcher).toBeTruthy();
    await act(async () => {
      switcher.click();
      await Promise.resolve();
    });

    expect(document.querySelector('.om-ads-campaign-action')).toBeNull();

    setAdsStudioSeed({ targetScenarioId: 'black-friday', startBlank: true });
    expect(peekAdsStudioSeed('black-friday')?.startBlank).toBe(true);

    scenarioCommands.length = 0;
    const onRoute = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <ScenarioWorkspace
            scenarioId="black-friday"
            runId={null}
            stepId={null}
            mode="studio"
            active
            onRoute={onRoute}
            onExplore={vi.fn()}
            onOpenHub={vi.fn()}
            onOpenDesignProject={vi.fn()}
            onOpenMotionProject={vi.fn().mockResolvedValue(true)}
            onOpenModelHub={vi.fn()}
            onOpenBlackFriday={vi.fn()}
            onOpenTemplateLibrary={vi.fn()}
            onOpenStudioScene={vi.fn()}
            onOpenProviders={vi.fn()}
            onOpenMcp={vi.fn()}
          />
        </I18nProvider>,
      );
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    expect(scenarioCommands).not.toContain('get');
    expect(onRoute).not.toHaveBeenCalledWith(expect.objectContaining({ run: RUN_ID }), expect.anything());
    expect(container.querySelector('[data-run-id]')?.getAttribute('data-run-id')).toBe('');
    expect(container.textContent).not.toContain('Seed DS-01 Daily Synbiotic');
    expect(container.textContent).not.toContain('Brief pre-filled');

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <ScenarioWorkspace
            scenarioId="black-friday"
            runId={RUN_ID}
            stepId={null}
            mode="studio"
            active
            onRoute={onRoute}
            onExplore={vi.fn()}
            onOpenHub={vi.fn()}
            onOpenDesignProject={vi.fn()}
            onOpenMotionProject={vi.fn().mockResolvedValue(true)}
            onOpenModelHub={vi.fn()}
            onOpenBlackFriday={vi.fn()}
            onOpenTemplateLibrary={vi.fn()}
            onOpenStudioScene={vi.fn()}
            onOpenProviders={vi.fn()}
            onOpenMcp={vi.fn()}
          />
        </I18nProvider>,
      );
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    expect(container.querySelector('[data-run-id]')?.getAttribute('data-run-id')).toBe(RUN_ID);
  });

  it('opens a historical run from AdsHubCampaignMenu directly on the deliverables showcase instead of the setup modal', async () => {
    const existingRun = makeRun();
    const summary: ScenarioRunSummary = {
      id: RUN_ID,
      scenarioId: 'black-friday',
      title: 'Seed DS-01 Daily Synbiotic',
      createdAt: existingRun.createdAt,
      updatedAt: existingRun.updatedAt,
      archivedAt: null,
      revision: 2,
      activeStepId: 'brief',
      poolCount: 1,
      doneSteps: 1,
      pendingJobs: 0,
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === PHASE1_CALL_URL) {
        const body = init?.body ? JSON.parse(String(init.body)) as { arguments?: { scenario?: { command?: string } } } : {};
        const command = body.arguments?.scenario?.command;
        if (command === 'list') return jsonResponse({ runs: [summary], nextOffset: null });
        if (command === 'get') return jsonResponse({ run: existingRun });
        return jsonResponse({ runs: [], run: existingRun });
      }
      return jsonResponse({ models: [], status: { providers: [] } });
    });

    const onOpenScenario = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <ScenarioHub
            category={null}
            active
            isMarketingRoute
            onCategory={vi.fn()}
            onOpenScenario={onOpenScenario}
            onExplore={vi.fn()}
          />
        </I18nProvider>,
      );
      await new Promise(resolve => setTimeout(resolve, 40));
    });

    const switcher = container.querySelector<HTMLButtonElement>('[data-hub-campaign-switcher]')!;
    await act(async () => {
      switcher.click();
      await Promise.resolve();
    });

    expect(document.querySelector('.om-sume-campaign-glyph')).toBeNull();

    const historyItem = document.querySelector<HTMLElement>('.om-sume-campaign-item')!;
    expect(historyItem).toBeTruthy();
    act(() => historyItem.click());
    expect(onOpenScenario).toHaveBeenLastCalledWith('black-friday', RUN_ID);

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <ScenarioWorkspace
            scenarioId="black-friday"
            runId={RUN_ID}
            stepId={null}
            mode="studio"
            active
            onRoute={vi.fn()}
            onExplore={vi.fn()}
            onOpenHub={vi.fn()}
            onOpenDesignProject={vi.fn()}
            onOpenMotionProject={vi.fn().mockResolvedValue(true)}
            onOpenModelHub={vi.fn()}
            onOpenBlackFriday={vi.fn()}
            onOpenTemplateLibrary={vi.fn()}
            onOpenStudioScene={vi.fn()}
            onOpenProviders={vi.fn()}
            onOpenMcp={vi.fn()}
          />
        </I18nProvider>,
      );
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    const studioShell = container.querySelector('[data-studio-view="black-friday"]')!;
    expect(studioShell.getAttribute('data-stage')).toBe('board');
    const workspace = container.querySelector('.om-ads-workspace')!;
    expect(workspace.getAttribute('data-layout')).toBe('showcase');
    expect(container.querySelector('[data-toggle-setup-drawer]')).toBeNull();
    expect(container.querySelector('[data-run-loop-panel]')?.textContent).toContain('Seed DS-01 Daily Synbiotic');
    expect(container.querySelector('[data-omnichannel-landing-grid]')).toBeTruthy();
    expect(container.querySelectorAll('.om-ads-channel-badge').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('.om-ads-size-badge').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('[data-refine-in-studio]').length).toBeGreaterThan(0);
  });
});
