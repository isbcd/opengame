import { Button } from 'open-design-ui/button';
import { classifyFailureCardGate } from '../../../../../shared/failure-card-gate.ts';
import type { GenerationJob, Modality } from '../../../../../shared/gateway.ts';
import { newTrackingId, reportEntitlementGateClick } from '../../../../../studio/src/motion/pageTracking.ts';
import type { Fields } from '../../../../../studio/src/motion/reporting.ts';
import { getGameHost } from '../binding.ts';
import { openMonetizationGate } from './gates.ts';

type GatePageName = NonNullable<Fields<'surface_view'>['page_name']>;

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
  if (!match) return null;
  const { classified, modality, hookId } = match;
  const isOverdue = classified.reason === 'billing_past_due';
  const studio = props.studioId ?? (modality === 'video' ? 'video' : modality === 'audio' ? 'sound' : 'image');
  const label = isOverdue ? t('View billing') : classified.reason === 'insufficient_balance' ? t('Top up credits') : t('Upgrade plan');

  return (
    <Button
      type="button"
      variant={props.variant ?? 'plain'}
      className={props.className}
      data-monetization-gate={classified.kind}
      onClick={() => {
        const entryId = newTrackingId();
        reportEntitlementGateClick(pageName, isOverdue ? 'view_billing' : 'open_pricing', hookId, {
          entry_id: entryId,
          studio_id: studio,
          modality,
        });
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
