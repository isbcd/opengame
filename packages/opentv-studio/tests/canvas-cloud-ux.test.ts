import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { CanvasDocument, CanvasNode } from '../../opentv-shared/types.ts';
import { quoteBatch, type CloudQuoteBatch, type CloudQuoteCard } from '../web/src/api/cloudJobs.ts';
import { ApiError } from '../web/src/api/job-poll.ts';
import { buildTvCanvasAttachNodesMessage } from '../web/src/components/home/superAgentHandoff.ts';
import {
  formatCloudQuoteError,
  formatCloudQuoteSummary,
  resolveCloudQuoteScope,
  TV_CLOUD_QUOTE_MAX_NODES,
} from '../web/src/store/cloudQuotePlan.ts';
import { isArtifactPaneEmbed, isStudioEmbed, isStudioPaneEmbed, resetStudioEmbedCache } from '../web/src/utils/studioEmbed.ts';

function makeNode(
  id: string,
  type: CanvasNode['type'],
  data: CanvasNode['data'] = {},
): CanvasNode {
  return {
    id,
    type,
    position: { x: 0, y: 0 },
    data: { label: id, ...data },
  };
}

function makeCanvas(nodes: CanvasNode[]): CanvasDocument {
  return {
    id: 'canvas-1',
    projectId: 'proj-1',
    name: 'Canvas 1',
    nodes,
    edges: [],
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
  };
}

describe('OPEND-8406: Cloud multi-node quote planning, incremental Run All, and errors', () => {
  it('supports multi-node selections and skips unpriced reference nodes', () => {
    const canvas = makeCanvas([
      makeNode('note-1', 'text', { label: 'Story Note' }),
      makeNode('img-1', 'image', { label: 'Shot 1', model: 'opendesign:nano-banana-3', status: 'idle' }),
      makeNode('vid-1', 'video', { label: 'Clip 1', model: 'opendesign:happywan', status: 'idle' }),
    ]);

    const plan = resolveCloudQuoteScope(canvas, { nodeIds: ['note-1', 'img-1', 'vid-1'] });
    assert.equal(plan.kind, 'ready');
    if (plan.kind === 'ready') {
      assert.equal(plan.nodeId, undefined);
      assert.deepEqual(plan.nodeIds, ['img-1', 'vid-1']);
      assert.equal(plan.skippedUnpricedCount, 1);
    }

    // Preserves single editor node stitch target via nodeId
    const editorCanvas = makeCanvas([makeNode('ed-1', 'editor', { label: 'Stitch' })]);
    const edPlan = resolveCloudQuoteScope(editorCanvas, { nodeIds: ['ed-1'] });
    assert.equal(edPlan.kind, 'ready');
    if (edPlan.kind === 'ready') {
      assert.equal(edPlan.nodeId, 'ed-1');
      assert.equal(edPlan.nodeIds, undefined);
    }
  });

  it('defaults cloud Run All to unrun and stale priced nodes, and prompts before rerunning all completed nodes', () => {
    const asset = {
      id: 'a1',
      projectId: 'proj-1',
      name: 'frame.png',
      kind: 'image' as const,
      source: 'generated' as const,
      relativePath: 'outputs/frame.png',
      url: 'https://cdn.example/frame.png',
      createdAt: '2026-12-01T00:00:00Z',
    };
    const mixedCanvas = makeCanvas([
      makeNode('img-done', 'image', {
        label: 'Done Keyframe',
        model: 'opendesign:nano-banana-3',
        status: 'completed',
        outputAssets: [asset],
      }),
      makeNode('img-stale', 'image', {
        label: 'Stale Keyframe',
        model: 'opendesign:nano-banana-3',
        status: 'completed',
        stale: true,
        outputAssets: [asset],
      }),
      makeNode('vid-idle', 'video', {
        label: 'New Clip',
        model: 'opendesign:happywan',
        status: 'idle',
      }),
    ]);

    const incremental = resolveCloudQuoteScope(mixedCanvas, { all: true });
    assert.equal(incremental.kind, 'ready');
    if (incremental.kind === 'ready') {
      assert.deepEqual(incremental.nodeIds, ['img-stale', 'vid-idle']);
      assert.equal(incremental.skippedCompletedCount, 1);
    }

    const doneCanvas = makeCanvas([
      makeNode('img-done', 'image', {
        label: 'Done Keyframe',
        model: 'opendesign:nano-banana-3',
        status: 'completed',
        outputAssets: [asset],
      }),
    ]);
    const allDone = resolveCloudQuoteScope(doneCanvas, { all: true });
    assert.equal(allDone.kind, 'all_completed');

    const forced = resolveCloudQuoteScope(doneCanvas, { all: true }, { rerunCompleted: true });
    assert.equal(forced.kind, 'ready');
    if (forced.kind === 'ready') {
      assert.equal(forced.nodeId, undefined);
      assert.equal(forced.nodeIds, undefined);
      assert.deepEqual(forced.targetIds, ['img-done']);
    }
  });

  it('rejects batches exceeding the cloud quote cap before hitting the server', () => {
    const nodes = Array.from({ length: TV_CLOUD_QUOTE_MAX_NODES + 2 }, (_, i) =>
      makeNode(`n-${i}`, 'image', { model: 'opendesign:nano-banana-3', status: 'idle' }),
    );
    const plan = resolveCloudQuoteScope(makeCanvas(nodes), { all: true });
    assert.equal(plan.kind, 'too_many');
    if (plan.kind === 'too_many') {
      assert.equal(plan.count, TV_CLOUD_QUOTE_MAX_NODES + 2);
      assert.equal(plan.max, TV_CLOUD_QUOTE_MAX_NODES);
    }
  });

  it('formats itemized cloud quote summaries and actionable server errors', () => {
    const nodes = Array.from({ length: 10 }, (_, i) =>
      makeNode(`shot-${i + 1}`, 'image', {
        label: `Shot ${i + 1}`,
        model: 'opendesign:google/nano-banana-3',
      }),
    );
    const card: CloudQuoteCard = {
      quoteId: 'q-1',
      baselineCost: '45',
      retakeCap: '9',
      pricedNodeIds: nodes.map((n) => n.id),
    };
    const summaryZh = formatCloudQuoteSummary(
      makeCanvas(nodes),
      card,
      { targetIds: nodes.map((n) => n.id), skippedCompletedCount: 2, skippedUnpricedCount: 1 },
      'zh-CN',
    );
    assert.match(summaryZh, /本次将运行 10 个节点 · 预计消耗 45 点/);
    assert.match(summaryZh, /已自动跳过 2 个已完成且未变更节点/);
    assert.match(summaryZh, /Shot 1 \(nano-banana-3\)/);
    assert.match(summaryZh, /其余 2 个节点/);

    const fallback = { changed: 'changed', failed: 'failed' };
    assert.match(
      formatCloudQuoteError(new ApiError('HTTP 402', 402), 'zh-CN', fallback),
      /积分不足/,
    );
    assert.match(
      formatCloudQuoteError(
        new ApiError('HTTP 400', 400, { detail: 'INVALID_BATCH: node(s) missing data.model: n1' }),
        'en-US',
        fallback,
      ),
      /missing a configured model/i,
    );
    assert.match(
      formatCloudQuoteError(
        new ApiError('HTTP 409', 409, { error: 'QUOTE_EXPIRED' }),
        'zh-CN',
        fallback,
      ),
      /报价已过期/,
    );
    assert.match(
      formatCloudQuoteError(new ApiError('HTTP 504', 504), 'en-US', fallback),
      /timed out|busy/i,
    );
    assert.match(
      formatCloudQuoteError(
        new ApiError('HTTP 400', 400, { detail: `INVALID_BATCH: Requested node subset is empty or exceeds the ${TV_CLOUD_QUOTE_MAX_NODES}-node batch limit.` }),
        'zh-CN',
        fallback,
      ),
      new RegExp(`${TV_CLOUD_QUOTE_MAX_NODES}`),
    );
    assert.match(
      formatCloudQuoteError(
        new ApiError('HTTP 400', 400, { error: 'INVALID_BATCH_COUNT', detail: 'batchCount must be an integer between 1 and 4.' }),
        'en-US',
        fallback,
      ),
      /1–4/,
    );
  });

  it('sends multi-node nodeIds in quoteBatch and never calls confirm when user declines', async () => {
    const calls: Array<{ path: string; body: CloudQuoteBatch }> = [];
    const request = async <T>(path: string, init?: RequestInit): Promise<T> => {
      calls.push({ path, body: JSON.parse(String(init?.body ?? '{}')) as CloudQuoteBatch });
      return {
        quoteId: 'q-multi',
        baselineCost: '12',
        retakeCap: '2',
        nodeIds: ['n1', 'n2'],
        pricedNodeIds: ['n1', 'n2'],
      } as unknown as T;
    };

    const controller = new AbortController();
    const declined = await quoteBatch(
      request,
      'proj-1',
      { canvasId: 'c-1', expectedRevision: '3', batchId: 'b-1', nodeIds: ['n1', 'n2'] },
      controller.signal,
      async (card) => {
        assert.deepEqual(card.pricedNodeIds, ['n1', 'n2']);
        return false;
      },
    );
    assert.equal(declined, undefined);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, '/projects/proj-1/quote-confirmations');
    assert.deepEqual(calls[0].body.nodeIds, ['n1', 'n2']);
  });
});

describe('OPEND-8406: Artifact pane embed detection and attach message builder', () => {
  it('builds opentv:attach-nodes payloads cleanly', () => {
    const msg = buildTvCanvasAttachNodesMessage({
      projectId: 'p1',
      canvasId: 'c1',
      nodes: [{ id: 'n1', type: 'image', label: 'Hero Keyframe', model: 'nano-banana-3' }],
    });
    assert.equal(msg.type, 'opentv:attach-nodes');
    assert.equal(msg.projectId, 'p1');
    assert.equal(msg.canvasId, 'c1');
    assert.equal(msg.nodes.length, 1);
  });

  it('distinguishes artifact split-pane embed from standalone TV studio embed without leaking sessionStorage', () => {
    const storageMap = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => { storageMap.set(k, v); },
      removeItem: (k: string) => { storageMap.delete(k); },
    };
    const origWindow = globalThis.window;
    try {
      const parentWin = {};
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: {
          location: { search: '?cloud=1&embed=studio&pane=1' },
          sessionStorage: fakeStorage,
          self: {},
          top: parentWin,
        },
      });
      resetStudioEmbedCache();
      assert.equal(isStudioEmbed(), true);
      assert.equal(isStudioPaneEmbed(), true);
      assert.equal(isArtifactPaneEmbed(), true);

      // Client-side navigation dropping search params inside the same artifact iframe keeps pane=1
      (globalThis.window as unknown as { location: { search: string } }).location = { search: '' };
      resetStudioEmbedCache();
      assert.equal(isStudioPaneEmbed(), true);
      assert.equal(isArtifactPaneEmbed(), true);

      // Explicit standalone TV Studio entry (`embed=studio` without pane) clears pane latch
      (globalThis.window as unknown as { location: { search: string } }).location = {
        search: '?cloud=1&embed=studio',
      };
      resetStudioEmbedCache();
      assert.equal(isStudioEmbed(), true);
      assert.equal(isStudioPaneEmbed(), false);
      assert.equal(isArtifactPaneEmbed(), false);

      // Legacy `pane=artifact` alias remains accepted for split-pane embed detection
      (globalThis.window as unknown as { location: { search: string } }).location = {
        search: '?cloud=1&embed=studio&pane=artifact',
      };
      resetStudioEmbedCache();
      assert.equal(isStudioPaneEmbed(), true);
      assert.equal(isArtifactPaneEmbed(), true);
    } finally {
      resetStudioEmbedCache();
      if (origWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          writable: true,
          value: origWindow,
        });
      }
    }
  });
});
