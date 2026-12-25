import { Button } from 'open-design-ui-studio/button';
import { classifyFailureCardGate } from '../../../../shared/failure-card-gate';
import type { GenerationJob, Modality } from '../../../../shared/gateway';
import { cleanBillingUrl } from '../../../../shared/product-identity';
import { useI18n } from '../../i18n/I18n';
import { isDesktopApp, openExternalUrl } from '../../utils/platformHost';
import { buildCloudSubscriptionUrl, getHostedSubscriptionAccount } from '../accountOffer';
import { useCloudWebMode } from '../entitlementModalBus';
import { isExternalBalanceFailure } from '../assetTasks';
import { newTrackingId, reportEntitlementGateClick } from '../pageTracking';
import type { Fields } from '../reporting';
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
  const resolved = resolveFailureCardGate(job, { pageName, studioId, fallbackModality });
  if (!resolved) return null;
  const { gate, modality, hookId } = resolved;
  const billingOverdue = gate.reason === 'billing_past_due';
  const balanceLow = gate.reason === 'insufficient_balance';
  const effectiveStudioId = studioId ?? (modality === 'video' ? 'video' : modality === 'audio' ? 'sound' : 'image');

  return (
    <Button
      type="button"
      variant={variant}
      className={className}
      data-monetization-gate={gate.kind}
      onClick={() => {
        const entryId = newTrackingId();
        reportEntitlementGateClick(pageName, billingOverdue ? 'view_billing' : 'open_pricing', hookId, {
          entry_id: entryId,
          studio_id: effectiveStudioId,
          modality,
        });
        if (billingOverdue) {
          if (openBilling) openBilling();
          else if (cloudWeb && !isDesktopApp() && getHostedSubscriptionAccount()?.authMode !== 'dev') {
            const url = buildCloudSubscriptionUrl(
              { hookId, entryId, studioId: effectiveStudioId, modality },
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
          entryId,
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
