import type { SuperAgentArtifact } from '../../../shared/super-agent';
import { FirstExportUpsellBar } from '../motion/monetization/FirstExportUpsellBar';

type UpsellStudioId = 'motion' | 'game' | 'design' | 'super_agent';

function resolveDeliverableUpsellStudioId(artifacts: readonly SuperAgentArtifact[]): UpsellStudioId {
  if (artifacts.some(item => item.kind === 'game-project')) return 'game';
  if (artifacts.some(item => item.kind === 'motion-project' || item.kind === 'motion-export' || item.kind === 'asset-video' || item.kind === 'asset-audio')) {
    return 'motion';
  }
  if (artifacts.some(item => item.kind === 'design-project' || item.kind === 'brand-kit' || item.kind === 'web' || item.kind === 'asset-image')) {
    return 'design';
  }
  return 'super_agent';
}

export function DeliverableExportUpsell({
  artifact,
  artifacts,
}: {
  artifact?: SuperAgentArtifact;
  artifacts?: readonly SuperAgentArtifact[];
}) {
  const list = artifacts ?? (artifact ? [artifact] : []);
  return <FirstExportUpsellBar studioId={resolveDeliverableUpsellStudioId(list)} pageName="creative_studio" />;
}
