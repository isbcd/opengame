import { useState } from 'react';
import type { GenerationJob } from '../../../../shared/gateway';
import type { MonetizationModality } from '../../../../shared/product-identity';
import { normalizeStudio } from '../../../../tracking/v2/contract.ts';
import { useI18n } from '../../i18n/I18n';
import { mapCreativePageToV2Page } from '../../router/routeRegistry';
import { safeSessionStorage } from '../../utils/safeStorage';
import { useAccountSummary } from '../AccountSettings';
import type { CreativePage } from '../exploreTracking';
import { getV2ActivePageContext } from '../trackingV2';
import { buildStudioPlacementId } from './composerModelGates';
import { InlineUpgradeStrip, resolveUpsellAudience } from './InlineUpgradeStrip';

const SESSION_DISMISSED_KEY = 'opendesign.e21-wait-upsell.dismissed.v1';

function readWaitDismissed(): boolean {
  try {
    return safeSessionStorage()?.getItem(SESSION_DISMISSED_KEY) === '1';
  } catch {
    // fail-open: sessionStorage reads may throw in restricted browsing modes.
    return false;
  }
}

function writeWaitDismissed(): void {
  try {
    safeSessionStorage()?.setItem(SESSION_DISMISSED_KEY, '1');
  } catch {
    // fail-open: keep in-memory dismissal when sessionStorage is restricted.
  }
}

export function resetGenerationWaitUpsellDismissal(): void {
  try {
    safeSessionStorage()?.removeItem(SESSION_DISMISSED_KEY);
  } catch {
    // fail-open: ignore storage cleanup errors in restricted environments.
  }
}

/**
 * E21 · Lightweight non-blocking single-line upsell bar during the 15–60s generation wait window.
 * Visible only to Guest / Free / Go users; hidden for Plus+ and dismissible without disrupting the job.
 */
export function GenerationWaitUpsellBar({
  job,
  pageName = 'assets',
  studioId,
}: {
  job: Pick<GenerationJob, 'id' | 'modality' | 'state'>;
  pageName?: CreativePage;
  studioId?: string;
}) {
  const { t } = useI18n();
  const { account } = useAccountSummary({ eager: false });
  const [dismissed, setDismissed] = useState(readWaitDismissed);

  if (dismissed || (job.state !== 'queued' && job.state !== 'running')) return null;
  const audience = resolveUpsellAudience(account, { allowGuest: true });
  if (!audience) return null;

  const activeStudio = studioId
    || getV2ActivePageContext()?.studio
    || (pageName === 'assets' ? 'assets' : 'motion');
  const modality: MonetizationModality =
    job.modality === 'image' || job.modality === 'video' || job.modality === 'audio' ? job.modality : 'all';
  const placementId = buildStudioPlacementId(activeStudio, modality, 'wait_upsell');

  return (
    <InlineUpgradeStrip
      testId="e21-wait-upsell-bar"
      surface="wait"
      compact
      dismissible
      onDismiss={() => {
        writeWaitDismissed();
        setDismissed(true);
      }}
      audience={audience}
      title={t('Upgrade to Plus to unlock Nano Banana 3, Seedream & cloud flagship multimodal models')}
      ctaLabel={t(audience === 'guest' ? 'Sign in to upgrade' : 'Upgrade to Plus')}
      pageName={pageName}
      v2Page={mapCreativePageToV2Page(pageName)}
      v2Area="entitlement_gate"
      studioId={activeStudio}
      v2Studio={normalizeStudio(activeStudio)}
      modality={modality}
      v2HookId="plan_tier_gate"
      entitlementHookId="studio_free_gate"
      placementId={placementId}
      viewKey={`e21_wait_upsell:${activeStudio}:${modality}`}
    />
  );
}
