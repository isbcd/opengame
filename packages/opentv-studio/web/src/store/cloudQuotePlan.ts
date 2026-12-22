import { TV_MAX_BATCH_COUNT, TV_QUOTE_MAX_NODES } from '../../../../../packages/opentv-contracts/quote-scope.ts';
import { getStaleNodeIds } from '../../../../../packages/opentv-shared/canvas-graph.ts';
import type { CanvasDocument, CanvasNode } from '../../../../../packages/opentv-shared/types.ts';
import type { WorkflowScope } from '../../../../../packages/opentv-shared/workflow-scope.ts';
import { ApiError } from '../api/job-poll.ts';
import type { CloudQuoteCard } from '../api/cloudJobs.ts';

/** Re-exported from packages/opentv-contracts/quote-scope.ts as the single source of truth. */
export const TV_CLOUD_QUOTE_MAX_NODES = TV_QUOTE_MAX_NODES;

const GENERATABLE_QUOTED_NODE_TYPES = new Set(['video', 'image', 'audio', 'text', 'script']);

export function hasCloudPricedModel(node: Pick<CanvasNode, 'type' | 'data'>): boolean {
  if (typeof node.data?.model !== 'string' || node.data.model.trim().length === 0) return false;
  return GENERATABLE_QUOTED_NODE_TYPES.has(node.type);
}

function isCompletedAndFresh(node: CanvasNode, staleIds: ReadonlySet<string>): boolean {
  if (node.data.status !== 'completed' || node.data.stale === true || staleIds.has(node.id)) {
    return false;
  }
  if (node.type === 'text' || node.type === 'script') {
    return Boolean(
      node.data.outputText?.trim() ||
        (node.data.scriptShots && node.data.scriptShots.length > 0) ||
        (node.data.outputAssets && node.data.outputAssets.length > 0),
    );
  }
  return Boolean(node.data.outputAssets && node.data.outputAssets.length > 0);
}

export type CloudQuotePlan =
  | {
      kind: 'ready';
      nodeId?: string;
      nodeIds?: string[];
      targetIds: string[];
      skippedCompletedCount: number;
      skippedUnpricedCount: number;
    }
  | {
      kind: 'all_completed';
      allPricedIds: string[];
    }
  | {
      kind: 'too_many';
      count: number;
      max: number;
    }
  | {
      kind: 'empty';
      reason: 'no_runnable_nodes' | 'no_priced_nodes';
    };

export function resolveCloudQuoteScope(
  canvas: Pick<CanvasDocument, 'nodes' | 'edges'>,
  scope: WorkflowScope,
  options?: { rerunCompleted?: boolean },
): CloudQuotePlan {
  const byId = new Map<string, CanvasNode>();
  for (const node of canvas.nodes) byId.set(node.id, node);

  if ('nodeIds' in scope) {
    const uniqueNodes: CanvasNode[] = [];
    const seen = new Set<string>();
    for (const id of scope.nodeIds) {
      if (seen.has(id)) continue;
      const found = byId.get(id);
      if (found) {
        seen.add(id);
        uniqueNodes.push(found);
      }
    }
    if (uniqueNodes.length === 0) {
      return { kind: 'empty', reason: 'no_runnable_nodes' };
    }
    // Single-node run preserves single renderable editor stitch as well as priced nodes.
    if (uniqueNodes.length === 1) {
      const single = uniqueNodes[0];
      if (!hasCloudPricedModel(single) && single.type !== 'editor') {
        return { kind: 'empty', reason: 'no_priced_nodes' };
      }
      return {
        kind: 'ready',
        nodeId: single.id,
        targetIds: [single.id],
        skippedCompletedCount: 0,
        skippedUnpricedCount: 0,
      };
    }

    const priced = uniqueNodes.filter(hasCloudPricedModel);
    const skippedUnpricedCount = uniqueNodes.length - priced.length;
    if (priced.length === 0) {
      return { kind: 'empty', reason: 'no_priced_nodes' };
    }
    if (priced.length > TV_CLOUD_QUOTE_MAX_NODES) {
      return { kind: 'too_many', count: priced.length, max: TV_CLOUD_QUOTE_MAX_NODES };
    }
    if (priced.length === 1) {
      return {
        kind: 'ready',
        nodeId: priced[0].id,
        targetIds: [priced[0].id],
        skippedCompletedCount: 0,
        skippedUnpricedCount,
      };
    }
    return {
      kind: 'ready',
      nodeIds: priced.map((n) => n.id),
      targetIds: priced.map((n) => n.id),
      skippedCompletedCount: 0,
      skippedUnpricedCount,
    };
  }

  // Whole-canvas run: default to incremental unrun/stale priced nodes.
  const allPriced = canvas.nodes.filter(hasCloudPricedModel);
  if (allPriced.length === 0) {
    const editors = canvas.nodes.filter((n) => n.type === 'editor');
    if (editors.length === 1) {
      return {
        kind: 'ready',
        nodeId: editors[0].id,
        targetIds: [editors[0].id],
        skippedCompletedCount: 0,
        skippedUnpricedCount: 0,
      };
    }
    return { kind: 'empty', reason: 'no_priced_nodes' };
  }

  if (options?.rerunCompleted) {
    if (allPriced.length > TV_CLOUD_QUOTE_MAX_NODES) {
      return { kind: 'too_many', count: allPriced.length, max: TV_CLOUD_QUOTE_MAX_NODES };
    }
    return {
      kind: 'ready',
      targetIds: allPriced.map((n) => n.id),
      skippedCompletedCount: 0,
      skippedUnpricedCount: 0,
    };
  }

  const staleIds = new Set(getStaleNodeIds(canvas.nodes));
  const pending = allPriced.filter((node) => !isCompletedAndFresh(node, staleIds));
  const skippedCompletedCount = allPriced.length - pending.length;

  if (pending.length === 0) {
    return { kind: 'all_completed', allPricedIds: allPriced.map((n) => n.id) };
  }
  if (pending.length > TV_CLOUD_QUOTE_MAX_NODES) {
    return { kind: 'too_many', count: pending.length, max: TV_CLOUD_QUOTE_MAX_NODES };
  }
  if (skippedCompletedCount === 0) {
    // Full-canvas quote lets the backend also queue renderable editor nodes automatically.
    return {
      kind: 'ready',
      targetIds: pending.map((n) => n.id),
      skippedCompletedCount: 0,
      skippedUnpricedCount: 0,
    };
  }
  if (pending.length === 1) {
    return {
      kind: 'ready',
      nodeId: pending[0].id,
      targetIds: [pending[0].id],
      skippedCompletedCount,
      skippedUnpricedCount: 0,
    };
  }
  return {
    kind: 'ready',
    nodeIds: pending.map((n) => n.id),
    targetIds: pending.map((n) => n.id),
    skippedCompletedCount,
    skippedUnpricedCount: 0,
  };
}

function shortModelName(model?: string): string {
  if (!model) return '';
  const cleaned = model.replace(/^opendesign:/, '').trim();
  const parts = cleaned.split('/');
  return parts[parts.length - 1] || cleaned;
}

const MAX_LISTED_NODES = 8;

export function formatCloudQuoteSummary(
  canvas: Pick<CanvasDocument, 'nodes'>,
  card: CloudQuoteCard,
  meta: {
    targetIds: string[];
    skippedCompletedCount: number;
    skippedUnpricedCount: number;
  },
  locale: string,
): string {
  const isZh = locale === 'zh-CN';
  const nodeById = new Map(canvas.nodes.map((n) => [n.id, n]));
  const ids =
    card.pricedNodeIds && card.pricedNodeIds.length > 0
      ? card.pricedNodeIds
      : card.nodeIds && card.nodeIds.length > 0
        ? card.nodeIds
        : card.nodeId
          ? [card.nodeId]
          : meta.targetIds;

  const lines: string[] = [];
  if (isZh) {
    lines.push(`本次将运行 ${ids.length} 个节点 · 预计消耗 ${card.baselineCost} 点`);
    if (Number(card.retakeCap) > 0) {
      lines.push(`重拍上限：${card.retakeCap} 点`);
    }
    if (meta.skippedCompletedCount > 0) {
      lines.push(`已自动跳过 ${meta.skippedCompletedCount} 个已完成且未变更节点`);
    }
    if (meta.skippedUnpricedCount > 0) {
      lines.push(`已忽略 ${meta.skippedUnpricedCount} 个无需计费的参考/说明节点`);
    }
  } else {
    lines.push(
      `Running ${ids.length} node${ids.length === 1 ? '' : 's'} · Estimated ${card.baselineCost} credits`,
    );
    if (Number(card.retakeCap) > 0) {
      lines.push(`Retake cap: ${card.retakeCap} credits`);
    }
    if (meta.skippedCompletedCount > 0) {
      lines.push(`Skipped ${meta.skippedCompletedCount} completed unchanged node(s)`);
    }
    if (meta.skippedUnpricedCount > 0) {
      lines.push(`Ignored ${meta.skippedUnpricedCount} unpriced reference node(s)`);
    }
  }

  const previewNodes = ids.slice(0, MAX_LISTED_NODES).map((id) => {
    const node = nodeById.get(id);
    const label = (node?.data.label || id).trim();
    const model = shortModelName(node?.data.model);
    return model ? `• ${label} (${model})` : `• ${label}`;
  });
  if (previewNodes.length > 0) {
    lines.push('');
    lines.push(...previewNodes);
    if (ids.length > MAX_LISTED_NODES) {
      const rest = ids.length - MAX_LISTED_NODES;
      lines.push(isZh ? `… 以及其余 ${rest} 个节点` : `… and ${rest} more node(s)`);
    }
  }

  lines.push('');
  lines.push(isZh ? '确认后开始本批次生成。' : 'Confirm to start this batch.');
  return lines.join('\n');
}

function extractBodyDetail(body: unknown): { code?: string; detail?: string } {
  if (!body || typeof body !== 'object') return {};
  const record = body as Record<string, unknown>;
  const code =
    typeof record.error === 'string'
      ? record.error
      : typeof record.code === 'string'
        ? record.code
        : undefined;
  const detail =
    typeof record.detail === 'string'
      ? record.detail
      : typeof record.message === 'string'
        ? record.message
        : undefined;
  return { code, detail };
}

export function formatCloudQuoteError(
  error: unknown,
  locale: string,
  fallback: { changed: string; failed: string },
): string {
  const isZh = locale === 'zh-CN';
  if (error instanceof ApiError) {
    const { code, detail } = extractBodyDetail(error.body);
    if (error.status === 409) {
      if (code === 'BATCH_ALREADY_CONFIRMED') {
        return isZh ? '该批次已确认提交，请勿重复运行。' : 'This batch was already confirmed.';
      }
      if (code === 'QUOTE_EXPIRED') {
        return isZh ? '报价已过期，请重新发起运行获取最新报价。' : 'The quote expired. Request a new quote.';
      }
      return fallback.changed;
    }
    if (error.status === 402) {
      return isZh
        ? '可用积分不足，本次未提交生成，请充值后重试。'
        : 'Insufficient credits. No generation was submitted.';
    }
    if (error.status === 401 || error.status === 403) {
      return isZh
        ? '当前登录已失效或无操作权限，请重新登录后重试。'
        : 'Your session expired or lacks permission. Please sign in and retry.';
    }
    if (error.status === 429) {
      return isZh
        ? '当前并发请求较多，请稍后再试。'
        : 'Too many concurrent requests. Please wait a moment and retry.';
    }
    if (error.status === 502 || error.status === 503 || error.status === 504) {
      return isZh
        ? '云端报价服务暂时繁忙或超时，请缩小选中节点范围后重试。'
        : 'Cloud quote service timed out or is temporarily busy. Try running fewer nodes.';
    }
    const rawDetail = (detail || error.message || '').trim();
    if (rawDetail && !/^HTTP \d+$/.test(rawDetail)) {
      if (/missing data\.model/i.test(rawDetail)) {
        return isZh
          ? '所选节点中有未配置模型的节点，请先选择生成模型后再运行。'
          : 'One or more selected nodes are missing a configured model. Select a model and retry.';
      }
      if (/exceeding the maximum batch size|exceeds the \d+-node batch limit/i.test(rawDetail)) {
        return isZh
          ? `单次批量运行最多支持 ${TV_CLOUD_QUOTE_MAX_NODES} 个节点，请框选部分节点分批运行。`
          : `Cloud batch runs support up to ${TV_CLOUD_QUOTE_MAX_NODES} nodes at a time. Select a smaller subset.`;
      }
      if (/batchCount/i.test(rawDetail)) {
        return isZh
          ? `云端单节点生成数量仅支持 1–${TV_MAX_BATCH_COUNT}，请调整后重试。`
          : `Cloud quoting supports a batch count of 1–${TV_MAX_BATCH_COUNT} per node. Adjust and retry.`;
      }
      return rawDetail.replace(/^INVALID_BATCH:\s*/i, '');
    }
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return isZh
      ? '云端报价请求超时，请框选部分节点分批运行。'
      : 'Cloud quote request timed out. Try selecting fewer nodes.';
  }
  return fallback.failed;
}
