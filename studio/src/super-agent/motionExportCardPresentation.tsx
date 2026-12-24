import { LEGACY_API_PREFIX } from '../../../shared/api-paths';
import { motionExportOrderTimestampMs } from '../../../shared/export-spec';
import type { SuperAgentArtifact } from '../../../shared/super-agent';
import { gameResourceUrl } from '../gameHostBoundary/api';
import { resolveMotionExportPlayUrl } from './motionExportUrls';
import type { MotionExportVersionMeta } from './assetPresentation';

type TranslateFn = (key: string, params?: Record<string, string | number>, context?: string) => string;

export function resolveDeliverableStageVideoUrl(
  artifact: SuperAgentArtifact,
  thumbUrl: string | null,
  cloud: boolean,
): string | null {
  if (thumbUrl || (artifact.kind !== 'motion-export' && artifact.kind !== 'asset-video')) return null;
  const url = artifact.kind === 'motion-export'
    ? resolveMotionExportPlayUrl(artifact, cloud)
    : gameResourceUrl((artifact.url || artifact.downloadUrl || '').replace(/^\/api\//, `${LEGACY_API_PREFIX}/`));
  return url || null;
}

export function formatMotionDeliverableSubtitle(
  artifact: SuperAgentArtifact,
  compactProject: boolean,
  motionExportMeta: MotionExportVersionMeta | undefined,
  locale: string,
  t: TranslateFn,
  formatClock: (seconds: number) => string,
): string | null {
  if (compactProject) return t('Opens latest editable project');
  if (artifact.kind !== 'motion-export') return null;
  const multiVersion = Boolean(motionExportMeta && motionExportMeta.totalVersions > 1);
  const history = multiVersion && motionExportMeta && !motionExportMeta.isLatest
    ? `V${motionExportMeta.versionNumber} · ${new Date(motionExportOrderTimestampMs(artifact)).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })}`
    : undefined;
  const duration = artifact.durationSec && Number.isFinite(artifact.durationSec) && artifact.durationSec > 0
    ? formatClock(artifact.durationSec).padStart(5, '0') : undefined;
  return [history || t('Motion Video'), duration].filter(Boolean).join(' · ');
}

export function MotionDeliverableCardTitle({
  artifact,
  motionExportMeta,
  t,
}: {
  artifact: SuperAgentArtifact;
  motionExportMeta?: MotionExportVersionMeta;
  t: TranslateFn;
}) {
  const title = <strong title={artifact.title}>{artifact.title}</strong>;
  if (artifact.kind !== 'motion-export' || !motionExportMeta || motionExportMeta.totalVersions <= 1 || !motionExportMeta.isLatest) {
    return title;
  }
  return (
    <span className="om-sa-export-title">
      {title}
      <span className="om-sa-export-latest">{t('Latest', {}, 'Motion export')}</span>
    </span>
  );
}
