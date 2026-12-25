import { useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { classifyFailureCardGate } from '../../../../../shared/failure-card-gate.ts';
import type { GenerationJob, Modality } from '../../../../../shared/gateway.ts';
import { normalizeHookId } from '../../../../../tracking/v2/contract.ts';
import type { MonetizationGateRequest } from '../../../../../studio/src/motion/monetization/monetizationGateBus.ts';
import { getGameHost } from '../binding.ts';
import { getV2ActivePageContext, trackV2ElementClicked, trackV2ElementViewed } from '../tracking/trackingV2.ts';
import { newCampaignEntryId } from './campaignAttribution.ts';
import { openMonetizationGate } from './gates.ts';

type GatePageName = NonNullable<MonetizationGateRequest['pageName']>;

export function resolveFailureCardGate(
  job: Pick<GenerationJob, 'state' | 'error' | 'errorCode' | 'result' | 'modality' | 'model'>,
  context: { pageName: GatePageName; studioId?: string; fallbackModality?: Modality },
) {
  const result = classifyFailureCardGate(job, context.fallbackModality);
  if (!result) return null;
  return {
    gate: { ...result.classified, pageName: context.pageName, studioId: context.studioId, modality: result.modality },
    modality: result.modality,
    hookId: result.hookId,
  };
}

export function FailureCardGateButton(props: {
  job: GenerationJob;
  pageName?: GatePageName;
  studioId?: string;
  fallbackModality?: Modality;
  variant?: 'plain' | 'ghost';
  className?: string;
  onRetryJob?: (job: GenerationJob) => void | Promise<unknown>;
  onOpenBilling?: () => void;
}) {
  const { t } = getGameHost().i18n.useI18n();
  const pageName = props.pageName ?? 'creative_studio';
  const match = classifyFailureCardGate(props.job, props.fallbackModality);
  const [entryId] = useState(newCampaignEntryId);
  const viewedKeyRef = useRef<string | null>(null);
  const viewKey = match ? `failure_card_gate:${props.job.id}:${match.hookId}` : null;
  const studio = match
    ? (props.studioId ?? (match.modality === 'video' ? 'video' : match.modality === 'audio' ? 'sound' : 'image'))
    : undefined;

  useEffect(() => {
    if (!match || !viewKey || viewedKeyRef.current === viewKey) return;
    viewedKeyRef.current = viewKey;
    const page = getV2ActivePageContext();
    trackV2ElementViewed(
      {
        page: page?.page ?? 'studio',
        ...(page?.scene ? { scene: page.scene } : {}),
        area: 'entitlement_gate',
        element: 'gate',
        hook_id: normalizeHookId(match.hookId),
        entry_id: entryId,
      },
      { studio, viewKey },
    );
  }, [match, viewKey, entryId, studio]);

  if (!match || !studio) return null;
  const { classified, modality, hookId } = match;
  const isOverdue = classified.reason === 'billing_past_due';
  const balanceLow = classified.reason === 'insufficient_balance';
  const label = isOverdue ? t('View billing') : balanceLow ? t('Top up credits') : t('Upgrade plan');

  return (
    <Button
      type="button"
      variant={props.variant ?? 'plain'}
      className={props.className}
      data-monetization-gate={classified.kind}
      onClick={() => {
        const page = getV2ActivePageContext();
        trackV2ElementClicked(
          {
            page: page?.page ?? 'studio',
            ...(page?.scene ? { scene: page.scene } : {}),
            area: 'entitlement_gate',
            element: isOverdue ? 'manage_subscription' : balanceLow ? 'recharge' : 'upgrade',
            ...(isOverdue || balanceLow ? {} : { nav_target: 'pricing' }),
            hook_id: normalizeHookId(hookId),
            entry_id: entryId,
          },
          { studio },
        );
        if (isOverdue && props.onOpenBilling) {
          props.onOpenBilling();
          return;
        }
        openMonetizationGate({
          ...classified,
          pageName,
          studioId: studio,
          modality,
          entryId,
          hookId,
          mediaFailure: true,
          ...(props.onRetryJob ? { onRecovered: () => props.onRetryJob?.(props.job) } : {}),
        });
      }}
    >
      {label}
    </Button>
  );
}
