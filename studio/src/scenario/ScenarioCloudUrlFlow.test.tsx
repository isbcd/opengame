// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { I18nProvider } from '../i18n/I18n';
import { findScenario } from '../../../shared/scenarios';
import type { ScenarioRun } from '../../../shared/scenario-runs';
import { ScenarioHub } from './ScenarioHub';
import { ScenarioStudioView } from './ScenarioStudioView';
import { clearAdsStudioSeed, peekAdsStudioSeed } from './adsStudioSeed';
import { useScenarioAgentTaskPoll, type ScenarioAgentTaskRef } from './useScenarioAgentTaskPoll';

vi.mock('./scenarioClient', async () => {
  const actual = await vi.importActual<typeof import('./scenarioClient')>('./scenarioClient');
  return {
    ...actual,
    scenarioClient: {
      ...actual.scenarioClient,
      list: vi.fn().mockResolvedValue({ runs: [], nextOffset: null }),
    },
  };
});

function makeRun(brief: Record<string, string | string[]> = {}, id = '11111111-1111-4111-8111-111111111111'): ScenarioRun {
  const scenario = findScenario('black-friday')!;
  return {
    schemaVersion: 1,
    id,
    scenarioId: 'black-friday',
    title: 'Promo Kit',
    locale: 'zh-CN',
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
    activeStepId: 'brief',
    brief,
    steps: Object.fromEntries(
      scenario.steps.map(step => [
        step.id,
        { stepId: step.id, status: 'todo', iterations: [], activeIterationId: null, bindings: {}, draft: {}, links: {} },
      ]),
    ),
    pool: [],
  };
}

describe('OpenAds relaxed URL-first launch flow', () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    clearAdsStudioSeed();
    originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ games: [], runs: [] }), { status: 200 }));
  });

  afterEach(async () => {
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    await act(async () => {
      root.unmount();
    });
    container.remove();
    clearAdsStudioSeed();
  });

  it('routes non-keyword D2C product URLs from ScenarioHub to the commerce kit instead of design-full-chain', async () => {
    const opened: string[] = [];
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <ScenarioHub
            active
            category="campaign"
            onOpenScenario={id => opened.push(id)}
          />
        </I18nProvider>,
      );
    });

    const input = container.querySelector('.om-fr-input, input[placeholder*="Shopify"], input[placeholder*="store"]') as HTMLInputElement | null;
    expect(input).toBeTruthy();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'https://allbirds.com/pages/wool-runner');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const submitBtn = Array.from(container.querySelectorAll('button')).find(btn =>
      /立即开始生成|Start generating/i.test(btn.textContent ?? ''),
    );
    expect(submitBtn).toBeTruthy();

    await act(async () => {
      submitBtn!.click();
    });

    expect(opened).toEqual(['black-friday']);
    const seed = peekAdsStudioSeed('black-friday');
    expect(seed?.url).toBe('https://allbirds.com/pages/wool-runner');
  });

  it('allows one-click generation in ScenarioStudioView with only a product URL and no productName or idea', async () => {
    const scenario = findScenario('black-friday')!;
    const run = makeRun({ pageUrl: 'https://brand.example.com/p/serum' });
    const startedIdeas: Array<string | undefined> = [];

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <ScenarioStudioView
            scenario={scenario}
            run={run}
            poolItems={[]}
            api={{
              ensureRun: async () => run,
              mutate: async () => ({ run }) as any,
              refresh: async () => {},
            }}
            toast={{ showToast: vi.fn() } as any}
            onAddPoolItems={async () => []}
            onRemovePoolItem={async () => {}}
            onOpenDesignProject={() => {}}
            onOpenMotionProject={async () => true}
            onCopyAgentPrompt={async () => true}
            onRunInSuperAgent={async (idea) => {
              startedIdeas.push(idea);
              return { chatId: 'chat-url-1', runId: run.id };
            }}
            onExportBundle={async () => null}
            exportingBundle={false}
            onOpenMcp={() => {}}
          />
        </I18nProvider>,
      );
    });

    const cta = Array.from(container.querySelectorAll('button')).find(btn =>
      /一键生成整套|Generate Full Kit/i.test(btn.textContent ?? ''),
    );
    expect(cta).toBeTruthy();

    await act(async () => {
      cta!.click();
    });

    expect(startedIdeas).toHaveLength(1);
  });

  it('still blocks generation when URL, photos, productName, and idea are all empty', async () => {
    const scenario = findScenario('black-friday')!;
    const run = makeRun({}, '11111111-1111-4111-8111-111111111112');
    const showToast = vi.fn();
    const onRunInSuperAgent = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <ScenarioStudioView
            scenario={scenario}
            run={run}
            poolItems={[]}
            api={{
              ensureRun: async () => run,
              mutate: async () => ({ run }) as any,
              refresh: async () => {},
            }}
            toast={{ showToast } as any}
            onAddPoolItems={async () => []}
            onRemovePoolItem={async () => {}}
            onOpenDesignProject={() => {}}
            onOpenMotionProject={async () => true}
            onCopyAgentPrompt={async () => true}
            onRunInSuperAgent={onRunInSuperAgent}
            onExportBundle={async () => null}
            exportingBundle={false}
            onOpenMcp={() => {}}
          />
        </I18nProvider>,
      );
    });

    const cta = Array.from(container.querySelectorAll('button')).find(btn =>
      /一键生成整套|Generate Full Kit/i.test(btn.textContent ?? ''),
    );
    expect(cta).toBeTruthy();

    await act(async () => {
      cta!.click();
    });

    expect(onRunInSuperAgent).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalled();
  });

  it('stops visibility-aware task polling immediately on permanent 404 (null) response', async () => {
    vi.useFakeTimers();
    const pollSpy = vi.fn().mockResolvedValue(null);
    const refreshSpy = vi.fn().mockResolvedValue(undefined);
    const transitions: ScenarioAgentTaskRef[] = [];

    function Harness({ task }: { task: ScenarioAgentTaskRef }) {
      useScenarioAgentTaskPoll({
        task,
        intervalMs: 4000,
        onPollAgentTask: pollSpy,
        onTaskTransition: next => transitions.push(next),
        onRefresh: refreshSpy,
      });
      return null;
    }

    await act(async () => {
      root.render(<Harness task={{ chatId: 'missing-chat', runId: 'run-1', state: 'running' }} />);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4100);
    });

    expect(pollSpy).toHaveBeenCalledTimes(1);
    expect(transitions).toEqual([{ chatId: 'missing-chat', runId: 'run-1', state: 'failed' }]);
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    // Further intervals must NOT keep polling once stopped.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    expect(pollSpy).toHaveBeenCalledTimes(1);
  });
});
