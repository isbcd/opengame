import type { TvCanvasGraphDocument, TvCanvasGraphNode } from '../../../../../packages/opentv-contracts/index.ts';
import type { CanvasNode, CanvasEdge } from '../../../../../packages/opentv-shared/types.ts';
import { planSteps } from '../workers/gen/plan.ts';
import { mediaReferences } from '../workers/gen/references.ts';
import { Denied } from './access.ts';

// Never trust quote hints on a saved node. Include outputs that the batch has yet to generate.
export function estimateInputs(node: TvCanvasGraphNode, graph: TvCanvasGraphDocument, planned = new Set<string>()) {
  const data = { ...node.data, nodeType: String(node.type ?? node.data.nodeType ?? '').trim().toLowerCase(), inputImages: 0, inputVideoSeconds: 0 };
  if (data.nodeType !== 'video' && data.nodeType !== 'image') return data;
  const [step] = planSteps(graph as { nodes: CanvasNode[]; edges?: CanvasEdge[] }, node.id);
  const nodes = new Map(graph.nodes.map(n => [n.id, n.data]));
  const { assets = [] } = mediaReferences(step, nodes, planned);
  const videos = assets.filter(asset => asset.role === 'video_ref');
  data.inputImages = assets.length - videos.length;
  if (data.nodeType === 'video' && (videos.length || ['video-to-video', 'video-extend'].includes(String(node.data.mode)))) {
    if (!videos.length || videos.some(v => !v.durationSec || !Number.isFinite(v.durationSec) || v.durationSec <= 0)) {
      throw new Denied(400, 'INPUT_VIDEO_DURATION_REQUIRED', 'The reference video duration is unknown. Attach a video with duration metadata.');
    }
    data.inputVideoSeconds = Math.ceil(videos.reduce((total, v) => total + v.durationSec!, 0));
  }
  return data;
}
