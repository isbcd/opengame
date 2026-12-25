import { useEffect, useRef } from 'react';
import { Button } from 'open-design-ui/button';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import { newCampaignEntryId } from './campaignAttribution';
import {
  entitlementAttributionFields,
  openEntitlementModal,
  type EntitlementHookId,
} from './entitlementModalBus';
import { isTrackingV2Protocol, trackV2ElementClicked, trackV2ElementViewedWithEntryId } from './trackingV2';
import { useV2RouteContext } from '../router/V2RouteContext';
import './EntitlementTouchpointCards.css';

function trackGateClick(payload: {
  page_name: 'creative_studio' | 'assets';
  area: 'entitlement_gate';
  element: 'sign_in' | 'view_plans' | 'select_model' | 'open_pricing';
  hook_id: EntitlementHookId;
  entry_id?: string;
} & ReturnType<typeof entitlementAttributionFields>) {
  if (typeof window === 'undefined') return;
  void import('./tracking').then(({ trackMotion }) => trackMotion('ui_click', payload));
}

/**
 * U3 · Guest empty state for Web cloud `/assets` when unauthenticated (replaces raw 401 error).
 */
export function AssetsGuestEmptyState({ suppressViewTracking = false }: { suppressViewTracking?: boolean } = {}) {
  const { t } = useI18n();
  const routeCtx = useV2RouteContext({ page: 'home' });
  const entryIdRef = useRef<string>(newCampaignEntryId());

  useEffect(() => {
    if (!suppressViewTracking && !routeCtx.suppressed) {
      const result = trackV2ElementViewedWithEntryId(
        {
          page: routeCtx.page,
          ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
          area: 'entitlement_gate',
          element: 'gate',
          hook_id: 'onboarding_signin',
          entry_id: entryIdRef.current,
        },
        { viewKey: 'entitlement_touchpoint_card:assets_empty' },
      );
      if (result.status === 'duplicate' && result.entryId) {
        entryIdRef.current = result.entryId;
      }
    }
  }, [suppressViewTracking, routeCtx.suppressed, routeCtx.page, routeCtx.scene]);

  return (
    <section className="om-assets-guest-empty" aria-label={t('Sign in to access your asset library')}>
      <div className="om-assets-guest-icon" aria-hidden="true">
        <RemixIcon name="folder-open-line" size={28} />
      </div>
      <h2 className="om-title">{t('Sign in to access your asset library')}</h2>
      <p className="om-muted">{t('Your generated images, videos, audio clips, and reusable media stay synced across devices once you sign in.')}</p>
      <Button
        variant="plain"
        className="om-button h-auto"
        data-primary
        onClick={() => {
          const clickedEntryId = entryIdRef.current;
          if (!isTrackingV2Protocol()) {
            entryIdRef.current = newCampaignEntryId();
          }
          trackGateClick({ page_name: 'assets', area: 'entitlement_gate', element: 'sign_in', hook_id: 'assets_empty' });
          trackV2ElementClicked({
            page: routeCtx.page,
            ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
            area: 'entitlement_gate',
            element: 'sign_in',
            hook_id: 'onboarding_signin',
            entry_id: clickedEntryId,
          });
          openEntitlementModal({ mode: 'guest', hookId: 'assets_empty', entryId: clickedEntryId });
        }}
      >
        <RemixIcon name="login-box-line" size={16} />
        {t('Sign in with OpenDesign')}
      </Button>
    </section>
  );
}
