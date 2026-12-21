import { RemixIcon } from '../icons/RemixIcons';
import { exceedsResolutionCap, imageResolutionCap } from './AccountSettings';
import './studioProjects.css';

type ResolutionAccount = Parameters<typeof imageResolutionCap>[0];

export function defaultProfileResolution(allowed: string[], preferred: unknown) {
  return typeof preferred === 'string' && allowed.includes(preferred) ? preferred : allowed[0];
}

export function isResolutionLockedForComposer(
  value: string,
  modality: string,
  account: ResolutionAccount,
  modelId: string | undefined,
  highResLockedForPlan: boolean,
): boolean {
  const imageCap = modality === 'image' ? imageResolutionCap(account, modelId) : undefined;
  return exceedsResolutionCap(value, imageCap)
    || (highResLockedForPlan && /^(2k|4k|2160p|1440p)$/i.test(value.trim()));
}

function lockedTierLabel(fieldKey: string, val: unknown): string | null {
  if (fieldKey !== 'resolution' || typeof val !== 'string') return null;
  if (/^(4k|2160p)$/i.test(val.trim())) return 'Max';
  if (/^(2k|1440p)$/i.test(val.trim())) return 'Pro';
  return null;
}

export function LockedTierBadge({
  fieldKey,
  value,
  iconSize = 12,
}: {
  fieldKey: string;
  value: unknown;
  iconSize?: number;
}) {
  return (
    <span className="om-locked-tier-badge">
      {lockedTierLabel(fieldKey, value)}
      <RemixIcon name="lock-line" size={iconSize} />
    </span>
  );
}
