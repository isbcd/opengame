import { useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui-studio/button';
import { classifyFailureCardGate } from '../../../../shared/failure-card-gate';
import type { GenerationJob, Modality } from '../../../../shared/gateway';
import { cleanBillingUrl } from '../../../../shared/product-identity';
import { normalizeHookId } from '../../../../tracking/v2/contract.ts';
import { useI18n } from '../../i18n/I18n';
import { mapCreativePageToV2Page } from '../../router/routeRegistry';
import { useV2RouteContext } from '../../router/V2RouteContext';
import { isDesktopApp, openExternalUrl } from '../../utils/platformHost';
import { buildCloudSubscriptionUrl, getHostedSubscriptionAccount } from '../accountOffer';
import { useCloudWebMode } from '../entitlementModalBus';
import { isExternalBalanceFailure } from '../assetTasks';
import { newTrackingId, reportEntitlementGateClick } from '../pageTracking';
import type { Fields } from '../reporting';
import { trackV2ElementClicked, trackV2ElementViewedWithEntryId } from '../trackingV2';
import { useOptionalWorkspaceChrome } from '../WorkspaceChromeContext';
import { openMonetizationGate } from './monetizationGateBus';

export function resolveFailureCardGate(
  job: Pick<GenerationJob, 'state' | 'error' | 'errorCode' | 'result' | 'modality' | 'model'>,
  context: {
    pageName: NonNullable<Fields<'surface_view'>['page_name']>;
    studioId?: string;
    fallbackModality?: Modality;
  },
) {
  const match = classifyFailureCardGate(job, context.fallbackModality);
  if (!match) return null;
  const { classified, modality, hookId } = match;
  return {
    gate: {
      kind: classified.kind,
      reason: classified.reason,
      pageName: context.pageName,
      ...(context.studioId !== undefined ? { studioId: context.studioId } : {}),
      modality,
    },
    modality,
    hookId,
  };
}

export function FailureCardGateButton({
  job,
  pageName = 'creative_studio',
  studioId,
  fallbackModality,
  variant = 'plain',
  className,
  onRetryJob,
  onOpenBilling,
}: {
  job: GenerationJob;
  pageName?: NonNullable<Fields<'surface_view'>['page_name']>;
  studioId?: string;
  fallbackModality?: Modality;
  variant?: 'plain' | 'ghost' | 'secondary';
  className?: string;
  onRetryJob?: (job: GenerationJob) => void | Promise<unknown>;
  onOpenBilling?: () => void;
}) {
  const { t } = useI18n();
  const cloudWeb = useCloudWebMode();
  const chrome = useOptionalWorkspaceChrome();
  const openBilling = onOpenBilling ?? chrome?.openSubscriptionSettings ?? chrome?.openAccountSettings;
  const routeCtx = useV2RouteContext({ page: mapCreativePageToV2Page(pageName) });
  const resolved = resolveFailureCardGate(job, { pageName, studioId, fallbackModality });
  const [entryId, setEntryId] = useState<string>(newTrackingId);
  const entryIdRef = useRef(entryId);
  entryIdRef.current = entryId;
  const viewedKeyRef = useRef<string | null>(null);
  const effectiveStudioId = resolved
    ? (studioId ?? (resolved.modality === 'video' ? 'video' : resolved.modality === 'audio' ? 'sound' : 'image'))
    : undefined;
  const viewKey = resolved ? `failure_card_gate:${job.id}:${resolved.hookId}` : null;

  useEffect(() => {
    if (!resolved || !viewKey || routeCtx.suppressed || viewedKeyRef.current === viewKey) return;
    viewedKeyRef.current = viewKey;
    const v2Result = trackV2ElementViewedWithEntryId(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'gate',
        hook_id: normalizeHookId(resolved.hookId),
        entry_id: entryIdRef.current,
      },
      { studio: effectiveStudioId, viewKey },
    );
    if (v2Result.status === 'duplicate' && v2Result.entryId && v2Result.entryId !== entryIdRef.current) {
      entryIdRef.current = v2Result.entryId;
      setEntryId(v2Result.entryId);
    }
  }, [resolved, viewKey, routeCtx.suppressed, routeCtx.page, routeCtx.scene, effectiveStudioId]);

  if (!resolved || !effectiveStudioId) return null;
  const { gate, modality, hookId } = resolved;
  const billingOverdue = gate.reason === 'billing_past_due';
  const balanceLow = gate.reason === 'insufficient_balance';

  return (
    <Button
      type="button"
      variant={variant}
      className={className}
      data-monetization-gate={gate.kind}
      onClick={() => {
        const clickedEntryId = entryIdRef.current;
        trackV2ElementClicked(
          {
            page: routeCtx.page,
            ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
            area: 'entitlement_gate',
            element: billingOverdue ? 'manage_subscription' : balanceLow ? 'recharge' : 'upgrade',
            ...(billingOverdue || balanceLow ? {} : { nav_target: 'pricing' }),
            hook_id: normalizeHookId(hookId),
            entry_id: clickedEntryId,
          },
          { studio: effectiveStudioId },
        );
        reportEntitlementGateClick(pageName, billingOverdue ? 'view_billing' : 'open_pricing', hookId, {
          entry_id: clickedEntryId,
          studio_id: effectiveStudioId,
          modality,
        });
        if (billingOverdue) {
          if (openBilling) openBilling();
          else if (cloudWeb && !isDesktopApp() && getHostedSubscriptionAccount()?.authMode !== 'dev') {
            const url = buildCloudSubscriptionUrl(
              { hookId, entryId: clickedEntryId, studioId: effectiveStudioId, modality },
              getHostedSubscriptionAccount(),
              { requireAuth: true },
            );
            const page = window.open(url, '_blank');
            if (page) page.opener = null;
          } else {
            void openExternalUrl(cleanBillingUrl('d')).catch(() => {});
          }
          return;
        }
        openMonetizationGate({
          ...gate,
          studioId: effectiveStudioId,
          entryId: clickedEntryId,
          hookId,
          mediaFailure: true,
          // The external host owns resumption. A web retry could create a second paid job.
          ...(onRetryJob && !isExternalBalanceFailure(job) ? { onRecovered: () => onRetryJob(job) } : {}),
        });
      }}
    >
      {billingOverdue ? t('View billing') : balanceLow ? t('Top up credits') : t('Upgrade plan')}
    </Button>
  );
}
