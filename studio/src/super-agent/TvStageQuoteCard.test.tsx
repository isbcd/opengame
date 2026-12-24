// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { ensureLocaleNamespaces, I18nProvider } from '../i18n/I18n';
import { closeMonetizationGate, getMonetizationGateSnapshot } from '../motion/monetization/monetizationGateBus';
import { TvStageQuoteCard } from './TvStageQuoteCard';
import { resetTvQuoteConfirmationCacheForTest, type TvStageQuoteCardData } from './tvStageQuote';

const QUOTE_ID = 'c'.repeat(128);

function makeCard(overrides: Partial<TvStageQuoteCardData> = {}): TvStageQuoteCardData {
  return {
    id: QUOTE_ID,
    quoteId: QUOTE_ID,
    projectId: 'proj-tv-1',
    canvasId: 'canvas-tv-1',
    expectedRevision: '15',
    batchId: 'stage-casting',
    stage: 'casting',
    baselineCost: '2352',
    retakeCap: '470',
    retakeCapPercent: 20,
    nodeIds: ['char_luli', 'char_suyao'],
    pricedNodeIds: ['char_luli', 'char_suyao'],
    canConfirmInChat: true,
    alreadyExecutedInChat: false,
    canvasArtifactId: 'art-tv-1',
    canvasWorkspaceId: 'ws-tv-1',
    ...overrides,
  };
}

describe('TvStageQuoteCard (OPEND-8429)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    resetTvQuoteConfirmationCacheForTest();
    closeMonetizationGate();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    resetTvQuoteConfirmationCacheForTest();
    closeMonetizationGate();
  });

  it.each([true, false])('separates the quoted base and additional retake cap in Chinese (partial=%s)', async partial => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 404 }));
    await ensureLocaleNamespaces('zh-CN', ['super-agent']);
    const card = makeCard({
      baselineCost: '20400', retakeCap: '4080', retakeCapPercent: 20, totalCanvasNodeCount: partial ? 7 : 2,
      nodeIds: partial ? ['char_luli', 'char_suyao'] : undefined, stage: undefined,
    });
    await act(async () => {
      root.render(<I18nProvider initialLocale="zh-CN"><TvStageQuoteCard card={card} /></I18nProvider>);
    });
    const summary = container.querySelector('.om-sa-approval-summary')?.textContent;
    expect(summary).toContain('基础预估 20,400 积分，重拍额度上限另计 4,080 积分。');
    expect(summary).toContain(partial ? '仅运行本阶段' : '确认后，节点将在右侧画布开始运行');
    expect(summary).not.toMatch(/20%|已扣|24,480/);
    expect(fetchSpy.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('uses the actual retake cap, not a percentage, and never infers a missing cap from a clipped preview', async () => {
    const render = async (retakeCap: string) => {
      await act(async () => {
        root.render(<I18nProvider initialLocale="en">
          <TvStageQuoteCard card={makeCard({ retakeCap, canConfirmInChat: false })} />
        </I18nProvider>);
      });
      return container.querySelector('.om-sa-approval-summary')?.textContent;
    };
    expect(await render('365')).toContain('Base estimate of 2,352 credits, plus up to 365 credits for retakes.');
    for (const cap of ['0', '', 'invalid']) {
      expect(await render(cap)).toBe('Base estimate of 2,352 credits. Open the TV canvas to review the full node list and confirm.');
    }
  });

  it('keeps the refreshed quote through timeline updates and only runs the new price on explicit approval', async () => {
    const freshId = 'e'.repeat(128);
    const confirmCalls: string[] = [];
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === 'GET' && url.includes('/quotes/')) return new Response('', { status: 404 });
      if (url.endsWith('/canvases/canvas-tv-1')) return json({ revision: '19', graph: { nodes: [
        { id: 'char_luli', type: 'image', data: { status: 'idle' } },
        { id: 'char_suyao', type: 'image', data: { status: 'idle' } },
      ] } });
      if (init?.method === 'POST' && url.endsWith('/quote-confirmations')) {
        return json({
          ...JSON.parse(String(init.body)), quoteId: freshId, baselineCost: '4600', retakeCap: '788',
          pricedNodeIds: ['char_luli', 'char_suyao'], totalCanvasNodeCount: 6, remainingUnfinishedNodeCount: 0,
        });
      }
      if (init?.method === 'POST' && url.endsWith('/confirm')) {
        confirmCalls.push(url);
        return json({ executedRunId: 'run-42' });
      }
      return new Response('', { status: 404 });
    });
    const renderTurn = () => act(async () => {
      root.render(<I18nProvider initialLocale="en">
        <TvStageQuoteCard card={makeCard()} isLatest onContinueTvWorkflow={vi.fn()} />
      </I18nProvider>);
    });
    const button = (label: string) => [...container.querySelectorAll('button')].find(b => b.textContent?.includes(label));
    await renderTurn();
    expect(button('Refresh quote')).toBeDefined();
    expect(button('Confirm & run')).toBeUndefined();
    await act(async () => { button('Refresh quote')!.click(); });
    await renderTurn();
    expect(container.textContent).toContain('Base estimate of 4,600 credits, plus up to 788 credits for retakes.');
    expect(container.textContent).not.toContain('2,352');
    expect(container.textContent).not.toContain('Other nodes will wait');
    expect(confirmCalls).toEqual([]);
    await act(async () => { button('Confirm & run')!.click(); });
    await renderTurn();
    expect(confirmCalls).toEqual([`/api/opentv/projects/proj-tv-1/quote-confirmations/${freshId}/confirm`]);
    expect(container.textContent).toContain('All remaining workflow nodes on this canvas are now running or completed.');
    expect(button('Confirm & run')).toBeUndefined();
    expect(button('Continue remaining nodes')).toBeUndefined();
  });

  it('never asks for confirmation on a quote already covered at parse time', async () => {
    await act(async () => {
      root.render(<I18nProvider initialLocale="en"><TvStageQuoteCard card={makeCard({
        canConfirmInChat: false, allCovered: true, activeNodeIds: ['char_luli'], completedNodeIds: ['char_suyao'],
      })} /></I18nProvider>);
    });
    expect(container.querySelector('[data-tv-quote-state="covered"]')).toBeTruthy();
    expect(container.textContent).not.toMatch(/Confirm & run|Open canvas to confirm|Overlap warning/);
  });

  it('confirms a TV stage quote against same-origin /confirm and focuses confirmed nodes on canvas', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (init?.method === 'GET' && url.includes(`/api/opentv/quotes/${QUOTE_ID}`)) {
        return new Response('', { status: 404 });
      }
      if (init?.method === 'POST' && url.includes(`/api/opentv/projects/proj-tv-1/quote-confirmations/${QUOTE_ID}/confirm`)) {
        return new Response(JSON.stringify({ executedRunId: 'run-42' }), { status: 200 });
      }
      return new Response('', { status: 500 });
    });

    const onFocus = vi.fn();
    const onNotify = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <TvStageQuoteCard
            card={makeCard()}
            isLatest
            onFocusTvCanvasNodes={onFocus}
            onNotify={onNotify}
          />
        </I18nProvider>,
      );
    });

    const confirmBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Confirm & run'),
    );
    expect(confirmBtn).toBeTruthy();

    await act(async () => {
      confirmBtn!.click();
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      `/api/opentv/projects/proj-tv-1/quote-confirmations/${QUOTE_ID}/confirm`,
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
      }),
    );
    expect(onFocus).toHaveBeenCalledWith({
      projectId: 'proj-tv-1',
      canvasId: 'canvas-tv-1',
      nodeIds: ['char_luli', 'char_suyao'],
      artifactId: 'art-tv-1',
    });
    expect(container.querySelector('.om-sa-tv-quote')?.getAttribute('data-tv-quote-state')).toBe('confirmed');
    expect(container.textContent).toContain('TV canvas stage running');
    expect(container.textContent).toContain('Base estimate of 2,352 credits, plus up to 470 credits for retakes.');
  });

  it('syncs already-confirmed status on mount via GET /api/opentv/quotes/:quoteId', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ quote_id: QUOTE_ID }), { status: 200 }),
    );

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <TvStageQuoteCard card={makeCard()} isLatest />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('.om-sa-tv-quote')?.getAttribute('data-tv-quote-state')).toBe('confirmed');
    expect(container.textContent).not.toContain('Confirm & run');
  });

  it('syncs confirmed status for non-latest historical quote cards and caches the confirmed result', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ quote_id: QUOTE_ID }), { status: 200 }),
    );

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <TvStageQuoteCard card={makeCard()} isLatest={false} />
        </I18nProvider>,
      );
    });

    const quoteStatusCalls = () =>
      fetchSpy.mock.calls.filter(([url]) => String(url).includes(`/api/opentv/quotes/${QUOTE_ID}`));

    expect(container.querySelector('.om-sa-tv-quote')?.getAttribute('data-tv-quote-state')).toBe('confirmed');
    expect(container.textContent).not.toContain('Confirm & run');
    expect(quoteStatusCalls()).toHaveLength(1);

    // Remounting the same historical card reuses cached confirmation without re-fetching.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <TvStageQuoteCard card={makeCard()} isLatest={false} />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('.om-sa-tv-quote')?.getAttribute('data-tv-quote-state')).toBe('confirmed');
    expect(quoteStatusCalls()).toHaveLength(1);
  });

  it('fails closed on truncated subset quotes without posting /confirm', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
    const onFocus = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <TvStageQuoteCard
            card={makeCard({ canConfirmInChat: false })}
            isLatest
            onFocusTvCanvasNodes={onFocus}
          />
        </I18nProvider>,
      );
    });

    const openBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Open canvas to confirm'),
    );
    expect(openBtn).toBeTruthy();
    await act(async () => {
      openBtn!.click();
    });
    expect(onFocus).toHaveBeenCalledTimes(1);
    const opentvCalls = fetchSpy.mock.calls.filter(([url]) => String(url).includes('/api/opentv/'));
    expect(opentvCalls).toHaveLength(0);
  });

  it('opens balance gate on 402 and shows conflict error on 409 REVISION_CONFLICT', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (init?.method === 'GET') return new Response('', { status: 404 });
      return new Response(JSON.stringify({ error: 'INSUFFICIENT_BALANCE' }), { status: 402 });
    });

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <TvStageQuoteCard card={makeCard()} isLatest />
        </I18nProvider>,
      );
    });

    const confirmBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Confirm & run'),
    );
    await act(async () => {
      confirmBtn!.click();
    });

    expect(getMonetizationGateSnapshot()?.kind).toBe('balance');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Insufficient balance');

    // Now test 409 REVISION_CONFLICT
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (init?.method === 'GET') return new Response('', { status: 404 });
      return new Response(JSON.stringify({ error: 'REVISION_CONFLICT' }), { status: 409 });
    });

    await act(async () => {
      confirmBtn!.click();
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('expired');
    // OPEND-8758: 409 conflict replaces the primary action with a live 1-click "Refresh quote" button.
    const refreshBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Refresh quote'),
    );
    expect(refreshBtn).toBeDefined();
    expect((refreshBtn as HTMLButtonElement).disabled).toBe(false);
  });

  it('displays human-readable node labels, partial-stage scope ratio, and offers one-click continuation after confirming a partial stage', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ quote_id: QUOTE_ID }), { status: 200 }),
    );
    const onContinue = vi.fn();

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="en">
          <TvStageQuoteCard
            card={makeCard({
              stage: undefined,
              nodeId: 'n-char-linye',
              nodeIds: undefined,
              pricedNodeIds: ['n-char-linye'],
              pricedNodeLabels: { 'n-char-linye': '主角三视图 · 侦探林夜' },
              totalCanvasNodeCount: 10,
              baselineCost: '0',
              retakeCap: '0',
            })}
            isLatest
            onContinueTvWorkflow={onContinue}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('Partial stage · 1/10 nodes');
    expect(container.textContent).toContain('Included nodes (1): 主角三视图 · 侦探林夜');
    expect(container.querySelector('.om-sa-approval-pre')?.textContent).toBe('主角三视图 · 侦探林夜');
    expect(container.textContent).toContain('Base estimate of 0 credits, plus up to 0 credits for retakes.');
    expect(container.textContent).toContain('Confirmed 1 of 10 nodes. The remaining 9 nodes have not started yet.');

    const continueBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Continue remaining nodes'),
    );
    expect(continueBtn).toBeTruthy();

    await act(async () => {
      continueBtn!.click();
    });
    expect(onContinue).toHaveBeenCalledTimes(1);
    expect(onContinue.mock.calls[0]?.[0]).toContain('remaining unfinished nodes');
  });
});
