import type { CloudDataOwner } from '../../shared/cloud-data-dir.ts';
import type { SuperAgentArtifact } from '../../shared/super-agent.ts';

export type MotionDeliverableMeta = Pick<SuperAgentArtifact,
  'archiveAssetId' | 'archiveVersionId' | 'durationSec' | 'sourceExportJobId' | 'exportAvailable'>;
export type MotionMetaMap = Map<string, MotionDeliverableMeta>;
export type MotionMetaResolver = (owner: CloudDataOwner, artifacts: readonly SuperAgentArtifact[]) => Promise<MotionMetaMap>;
type Lookup = (artifacts: readonly SuperAgentArtifact[]) => Promise<MotionMetaMap>;
const lookups = new Map<string, Lookup>();

export function setMotionDeliverableLookup(directory: string, lookup?: Lookup) {
  if (lookup) lookups.set(directory, lookup);
  else lookups.delete(directory);
}

export function motionDeliverableLookupFor(directory: string) {
  return lookups.get(directory);
}

export function motionMetaKey(card: SuperAgentArtifact): string | undefined {
  if (card.kind === 'motion-export' && card.jobId) return 'export:' + card.jobId;
  if (card.kind === 'asset-video' && card.assetId && card.versionId) return 'asset:' + card.assetId + ':' + card.versionId;
}
