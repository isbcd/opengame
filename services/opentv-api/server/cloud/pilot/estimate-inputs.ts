import type { TvCanvasGraphDocument, TvCanvasGraphNode } from '../../../../../packages/opentv-contracts/index.ts';
import type { CanvasNode, CanvasEdge } from '../../../../../packages/opentv-shared/types.ts';
import { resolveNodeOutputAssetId } from '../workers/gen/media.ts';
import { planSteps } from '../workers/gen/plan.ts';
import { Denied } from './access.ts';

// Derive counts from the same roles and assets as dispatch. Never trust quote hints on a saved node.
export function estimateInputs(node: TvCanvasGraphNode, graph: TvCanvasGraphDocument) {
  const data = { ...node.data, nodeType: node.type ?? node.data.nodeType, inputImages: 0, inputVideoSeconds: 0 };
  if (data.nodeType !== 'video') return data;
  const [step] = planSteps(graph as { nodes: CanvasNode[]; edges?: CanvasEdge[] }, node.id);
  const images = new Set<string>();
  const videos = new Map<string, number | undefined>();
  for (const input of step.mediaInputs ?? []) {
    const source = graph.nodes.find(n => n.id === input.sourceNodeId);
    const asset = resolveNodeOutputAssetId(source?.data);
    const key = asset?.assetId ?? `planned:${input.sourceNodeId}`;
    if (input.role === 'video_ref') videos.set(key, asset?.durationSec);
    else images.add(`${input.role}:${key}`);
  }
  for (const asset of step.staticAssets ?? []) {
    if (asset.role === 'video_ref') videos.set(asset.assetId, asset.durationSec ?? videos.get(asset.assetId));
    else images.add(`${asset.role}:${asset.assetId}`);
  }
  data.inputImages = images.size;
  if (videos.size || ['video-to-video', 'video-extend'].includes(String(node.data.mode))) {
    const seconds = videos.values().next().value;
    if (!seconds || !Number.isFinite(seconds) || seconds <= 0) {
      throw new Denied(400, 'INPUT_VIDEO_DURATION_REQUIRED', 'The reference video duration is unknown. Attach a video with duration metadata.');
    }
    data.inputVideoSeconds = Math.ceil(seconds);
  }
  return data;
}
