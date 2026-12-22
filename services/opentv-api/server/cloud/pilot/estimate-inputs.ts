import type { TvCanvasGraphDocument, TvCanvasGraphNode } from '../../../../../packages/opentv-contracts/index.ts';
import { planSteps } from '../workers/gen/plan.ts';
import { mediaReferences } from '../workers/gen/references.ts';
import { Denied } from './access.ts';

type ReadDuration = (asset: string) => Promise<number | undefined>;

// Never trust quote hints on a saved node. Include outputs that the batch has yet to generate.
export async function estimateInputs(
  node: TvCanvasGraphNode,
  graph: TvCanvasGraphDocument,
  planned = new Set<string>(),
  readDuration?: ReadDuration,
) {
  const nodeType = String(node.type ?? node.data.nodeType ?? '').trim().toLowerCase();
  const data = { ...node.data, nodeType, inputImages: 0, inputVideoSeconds: 0, hasVideoInput: false };
  if (nodeType !== 'video' && nodeType !== 'image') return data;
  const [step] = planSteps(graph as Parameters<typeof planSteps>[0], node.id);
  const nodes = new Map(graph.nodes.map(n => [n.id, n.data]));
  const { assets, missing } = mediaReferences(step, nodes, planned);
  if (missing) {
    throw new Denied(400, 'MISSING_UPSTREAM_ASSET', `Generate the upstream image "${missing.sourceNodeId}" first or include it in this run.`);
  }
  const videos = assets.filter(asset => asset.role === 'video_ref');
  data.inputImages = assets.length - videos.length;
  data.hasVideoInput = nodeType === 'video' && (videos.length > 0 || ['video-to-video', 'video-extend'].includes(String(node.data.mode)));
  if (!data.hasVideoInput) return data;

  let total = 0;
  for (const video of videos) {
    let seconds = video.durationSec;
    if ((!seconds || seconds <= 0 || !Number.isFinite(seconds)) && !video.assetId.startsWith('planned:')) {
      seconds = await readDuration?.(video.assetId).catch(() => undefined);
    }
    // A partial duration would misprice a multi-clip input.
    if (!seconds || seconds <= 0 || !Number.isFinite(seconds)) {
      total = 0;
      break;
    }
    total += seconds;
  }
  if (total > 0 && total <= 3600) data.inputVideoSeconds = Math.ceil(total);
  else console.warn('OpenTV reference duration unavailable, quoting without input_video_seconds', { nodeId: node.id });
  return data;
}
