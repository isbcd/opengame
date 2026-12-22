import { resolveNodeOutputAssetId } from './media.ts';
import type { Step, StepStaticAsset } from './plan.ts';

// Resolve and deduplicate by role exactly once for both pricing and upload.
// A planned output has no asset ID until its parent finishes.
export function mediaReferences(
  step: Step,
  nodes: ReadonlyMap<string, Record<string, unknown>>,
  planned?: ReadonlySet<string>,
) {
  const refs = new Map<string, StepStaticAsset & { slot: string }>();
  const add = (asset: StepStaticAsset, slot: string) => {
    const key = `${asset.role}:${asset.assetId}`;
    if (!refs.has(key)) refs.set(key, { ...asset, slot });
  };
  for (const [idx, input] of (step.mediaInputs ?? []).entries()) {
    const { role, sourceNodeId } = input;
    const resolved = planned?.has(sourceNodeId) ? null : resolveNodeOutputAssetId(nodes.get(sourceNodeId));
    if (!resolved && !planned) return { missing: input } as const;
    add({
      role,
      assetId: resolved?.assetId ?? `planned:${sourceNodeId}`,
      durationSec: resolved?.durationSec,
    }, `edge-${idx}-${role}`);
  }
  for (const [idx, item] of (step.staticAssets ?? []).entries()) {
    add(item, `static-${idx}-${item.role}`);
  }
  return { assets: [...refs.values()] } as const;
}
