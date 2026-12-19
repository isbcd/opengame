import type { MouseEvent } from 'react';
import { Button } from 'open-design-ui/button';
import { isEntitlementHookId } from '../../../shared/entitlement-hooks';
import type { AccountSummary } from '../../../shared/provider-directory';
import { normalizeHookId } from '../../../tracking/v2/contract.ts';
import type { EntitlementHookId } from '../../../tracking/events.ts';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { formatBalance, planLabel, quotaShare } from '../motion/BalanceEntry';
import { isUltraPlanTier } from '../motion/yearEndFlagships';
import { campaignPricingUrl, campaignRechargeUrl, useBlackFridayActive } from '../motion/campaignAttribution';
import { markExternalCheckoutPending, useCloudWebMode } from '../motion/entitlementModalBus';
import { openBalanceGate } from '../motion/monetization/monetizationGateBus';
import { classifyBalanceGateAudience, nextHigherPlanForSubscriber } from '../../../shared/plan-audience';
import { reportEntitlementGateClick } from '../motion/pageTracking';
import { trackV2ElementClicked } from '../motion/trackingV2';
import { yearEndFields } from '../motion/yearEndTracking';
import './balanceGateActionCard.css';

export type ResolvedGateStudio = 'game' | 'motion' | 'design' | 'super_agent';

export interface BalanceGateActionCardProps {
  descriptionId: string;
  hookId: EntitlementHookId;
  entryId: string;
  resolvedStudio: ResolvedGateStudio;
  account: AccountSummary | null | undefined;
  onRotateEntryId: () => void;
  onRecovered?: () => void | Promise<unknown>;
}

/**
 * Unified SuperAgent balance/quota gate card (E07).
 *
 * Keeps copy clean and direct (no redundant "progress saved / auto-resume" row) and
 * adapts primary/secondary CTAs by subscription tier:
 * - Free / Go: Primary = Plus Monthly (low monthly threshold + all image/video multimodal models),
 *   Secondary = $10 one-time credit top-up (no auto-renew).
 * - Plus / Pro / Max / Ultra / Team: Primary = Top up $10 to continue, Secondary = View higher plans.
 */
export function BalanceGateActionCard({
  descriptionId,
  hookId,
  entryId,
  resolvedStudio,
  account,
  onRotateEntryId,
  onRecovered,
}: BalanceGateActionCardProps) {
  const { locale, t } = useI18n();
  const cloud = useCloudWebMode();
  const campaign = useBlackFridayActive();

  const signedInPlan = account?.state === 'signed-in' && !account.billingUnavailable
    ? account.plan?.trim().toLowerCase()
    : undefined;
  const audience = classifyBalanceGateAudience(signedInPlan);
  const isPaid = audience === 'paid';
  const nextHigherPlan = nextHigherPlanForSubscriber(signedInPlan);
  const showCampaignPromo = campaign && !isUltraPlanTier(signedInPlan);
  const planText = signedInPlan ? planLabel(signedInPlan, t) : null;

  const balanceText = account?.state === 'signed-in' && account.balance != null
    ? formatBalance(account.balance)
    : null;
  const quotaPercent = account?.state === 'signed-in'
    ? quotaShare(account.quota)
    : null;

  const title = t('Top up OpenDesign balance');
  const description = isPaid
    ? t('Your available credits are depleted. Top up $10 in one-time credits to keep running, or view higher plans for a larger quota.')
    : t('Your balance is too low to continue. Start Plus Monthly for a low monthly rate with all image & video multimodal models (not included in Go), or top up once.');

  const v2HookId = normalizeHookId(hookId) ?? 'insufficient_balance_gate';
  const checkoutPendingHookId = isEntitlementHookId(hookId) ? hookId : 'failure_card_topup';

  const plusMonthlyPlacementId = `cloud_web__balance_gate__${resolvedStudio}__all__e07_plus_monthly`;
  const oneTimePackPlacementId = `cloud_web__balance_gate__${resolvedStudio}__all__e07_topup_10`;
  const paidTopUpPlacementId = `cloud_web__balance_gate__${resolvedStudio}__all__e07_paid_topup_10`;
  const higherPlansPlacementId = `cloud_web__balance_gate__${resolvedStudio}__all__e07_higher_plans`;

  const plusMonthlyHref = campaignPricingUrl(locale, 'balance_gate', entryId, {
    hookId,
    studioId: resolvedStudio,
    modality: 'all',
    recommendedPlan: 'plus',
    billingCycle: 'monthly',
    placementId: plusMonthlyPlacementId,
  });
  const higherPlansHref = campaignPricingUrl(locale, 'balance_gate', entryId, {
    hookId,
    studioId: resolvedStudio,
    modality: 'all',
    placementId: higherPlansPlacementId,
    ...(nextHigherPlan ? { recommendedPlan: nextHigherPlan } : {}),
  });
  const freeRechargeHref = campaignRechargeUrl('balance_gate', entryId, {
    hookId,
    studioId: resolvedStudio,
    modality: 'all',
    placementId: oneTimePackPlacementId,
  });
  const paidRechargeHref = campaignRechargeUrl('balance_gate', entryId, {
    hookId,
    studioId: resolvedStudio,
    modality: 'all',
    placementId: paidTopUpPlacementId,
  });

  function reportClick(
    element: 'upgrade' | 'recharge',
    optionValue: 'plus_monthly' | 'one_time_pack' | 'topup_continue' | 'higher_plans',
    clickedId: string,
    target?: { tier?: 'plus' | 'pro' | 'max' | 'ultra'; interval?: 'month' | 'year' },
  ) {
    const yeFields = yearEndFields('ye_12', {
      account: signedInPlan ? { state: 'signed-in', plan: signedInPlan } : undefined,
      campaign,
      ...(target?.tier ? { targetTier: target.tier } : {}),
      ...(target?.interval ? { targetInterval: target.interval } : {}),
    });
    reportEntitlementGateClick('creative_studio', 'open_pricing', hookId, {
      studio_id: resolvedStudio,
      entry_id: clickedId,
      ...yeFields,
    });
    trackV2ElementClicked(
      {
        page: 'chat',
        area: 'entitlement_gate',
        element,
        option_value: optionValue,
        hook_id: v2HookId,
        entry_id: clickedId,
      },
      { studio: resolvedStudio },
    );
  }

  function handlePlusMonthlyAnchor(event: MouseEvent<HTMLAnchorElement>) {
    const clickedId = entryId;
    event.currentTarget.href = campaignPricingUrl(locale, 'balance_gate', clickedId, {
      hookId,
      studioId: resolvedStudio,
      modality: 'all',
      recommendedPlan: 'plus',
      billingCycle: 'monthly',
      placementId: plusMonthlyPlacementId,
      persistAuthContext: true,
    });
    reportClick('upgrade', 'plus_monthly', clickedId, { tier: 'plus', interval: 'month' });
    markExternalCheckoutPending(checkoutPendingHookId, clickedId, { studioId: resolvedStudio, userPlan: signedInPlan });
    onRotateEntryId();
  }

  function handlePlusMonthlyButton() {
    const clickedId = entryId;
    reportClick('upgrade', 'plus_monthly', clickedId, { tier: 'plus', interval: 'month' });
    openBalanceGate({
      reason: 'plan_not_included',
      recommendedPlan: 'plus',
      billingCycle: 'monthly',
      pageName: 'creative_studio',
      studioId: resolvedStudio,
      entryId: clickedId,
      hookId,
      ...(onRecovered ? { onRecovered } : {}),
    });
    onRotateEntryId();
  }

  function handleRechargeAnchor(
    event: MouseEvent<HTMLAnchorElement>,
    optionValue: 'one_time_pack' | 'topup_continue',
  ) {
    const clickedId = entryId;
    event.currentTarget.href = campaignRechargeUrl('balance_gate', clickedId, {
      hookId,
      studioId: resolvedStudio,
      modality: 'all',
      placementId: optionValue === 'topup_continue' ? paidTopUpPlacementId : oneTimePackPlacementId,
      persistAuthContext: true,
    });
    reportClick('recharge', optionValue, clickedId);
    markExternalCheckoutPending(checkoutPendingHookId, clickedId, { studioId: resolvedStudio, userPlan: signedInPlan });
    onRotateEntryId();
  }

  function handleRechargeButton(optionValue: 'one_time_pack' | 'topup_continue') {
    const clickedId = entryId;
    reportClick('recharge', optionValue, clickedId);
    openBalanceGate({
      reason: 'insufficient_balance',
      mediaFailure: true,
      pageName: 'creative_studio',
      studioId: resolvedStudio,
      entryId: clickedId,
      hookId,
      ...(onRecovered ? { onRecovered } : {}),
    });
    onRotateEntryId();
  }

  function handleHigherPlansAnchor(event: MouseEvent<HTMLAnchorElement>) {
    const clickedId = entryId;
    event.currentTarget.href = campaignPricingUrl(locale, 'balance_gate', clickedId, {
      hookId,
      studioId: resolvedStudio,
      modality: 'all',
      placementId: higherPlansPlacementId,
      ...(nextHigherPlan ? { recommendedPlan: nextHigherPlan } : {}),
      persistAuthContext: true,
    });
    reportClick('upgrade', 'higher_plans', clickedId, nextHigherPlan ? { tier: nextHigherPlan } : undefined);
    markExternalCheckoutPending(checkoutPendingHookId, clickedId, { studioId: resolvedStudio, userPlan: signedInPlan });
    onRotateEntryId();
  }

  function handleHigherPlansButton() {
    const clickedId = entryId;
    reportClick('upgrade', 'higher_plans', clickedId, nextHigherPlan ? { tier: nextHigherPlan } : undefined);
    openBalanceGate({
      reason: 'plan_not_included',
      ...(nextHigherPlan ? { recommendedPlan: nextHigherPlan } : {}),
      pageName: 'creative_studio',
      studioId: resolvedStudio,
      entryId: clickedId,
      hookId,
      ...(onRecovered ? { onRecovered } : {}),
    });
    onRotateEntryId();
  }

  const hasMetrics = Boolean(planText || balanceText || quotaPercent !== null);

  return (
    <div
      className="om-sa-action-card om-sa-action-card-structured"
      data-kind="top_up"
      data-paid="true"
      data-audience={audience}
      data-studio={resolvedStudio}
      role="group"
      aria-label={title}
    >
      <div className="om-sa-action-card-head">
        <div className="om-sa-action-card-title">
          <span className="om-sa-action-card-icon" aria-hidden="true">
            <RemixIcon name="error-warning-line" size={15} />
          </span>
          <strong>{title}</strong>
        </div>
        <span className="om-sa-action-card-tag" data-tone="warn">
          {t('Credits required')}
        </span>
      </div>

      <div className="om-sa-action-card-body om-sa-action-card-copy">
        <p id={descriptionId}>{description}</p>
        {hasMetrics && (
          <div className="om-sa-action-card-kv-list">
            {planText && (
              <div className="om-sa-action-card-kv">
                <span>{t('Current plan')}</span>
                <strong>{planText}</strong>
              </div>
            )}
            {balanceText && (
              <div className="om-sa-action-card-kv">
                <span>{t('Current balance')}</span>
                <strong data-tone="warn">{balanceText}</strong>
              </div>
            )}
            {quotaPercent !== null && (
              <div className="om-sa-action-card-kv">
                <span>{t('Weekly quota')}</span>
                <strong>{`${Math.round(quotaPercent * 100)}%`}</strong>
              </div>
            )}
          </div>
        )}
        {showCampaignPromo && (
          <div className="om-sa-action-card-promo">
            <span className="om-sa-action-card-promo-copy">
              <RemixIcon name="flashlight-fill" size={12} />
              <span>{t('Year-End 60% off · Unlimited game assets up to 365 days')}</span>
            </span>
            <span className="om-sa-action-card-promo-badge" lang="en">-60%</span>
          </div>
        )}
      </div>

      <div className="om-sa-action-card-foot">
        <div className="om-sa-action-card-actions">
          {isPaid ? (
            <>
              {cloud ? (
                <a
                  className="om-sa-action-card-ghost om-sa-action-card-btn"
                  href={higherPlansHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-cta="view_higher_plans"
                  onClick={handleHigherPlansAnchor}
                >
                  {t('View higher plans')}
                </a>
              ) : (
                <Button
                  variant="plain"
                  type="button"
                  className="om-sa-action-card-ghost om-sa-action-card-btn"
                  data-cta="view_higher_plans"
                  onClick={handleHigherPlansButton}
                >
                  {t('View higher plans')}
                </Button>
              )}
              {cloud ? (
                <a
                  className="om-sa-deliverable-btn om-sa-action-card-btn"
                  data-primary
                  data-cta="topup_continue"
                  aria-describedby={descriptionId}
                  href={paidRechargeHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={event => handleRechargeAnchor(event, 'topup_continue')}
                >
                  <span>{t('Top up $10 to continue')}</span>
                </a>
              ) : (
                <Button
                  variant="plain"
                  type="button"
                  className="om-sa-deliverable-btn om-sa-action-card-btn"
                  data-primary
                  data-cta="topup_continue"
                  aria-describedby={descriptionId}
                  onClick={() => handleRechargeButton('topup_continue')}
                >
                  <span>{t('Top up $10 to continue')}</span>
                </Button>
              )}
            </>
          ) : (
            <>
              {cloud ? (
                <a
                  className="om-sa-action-card-ghost om-sa-action-card-btn"
                  href={freeRechargeHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-cta="one_time_topup"
                  onClick={event => handleRechargeAnchor(event, 'one_time_pack')}
                >
                  {t('Top up $10 once (no auto-renew)')}
                </a>
              ) : (
                <Button
                  variant="plain"
                  type="button"
                  className="om-sa-action-card-ghost om-sa-action-card-btn"
                  data-cta="one_time_topup"
                  onClick={() => handleRechargeButton('one_time_pack')}
                >
                  {t('Top up $10 once (no auto-renew)')}
                </Button>
              )}
              {cloud ? (
                <a
                  className="om-sa-deliverable-btn om-sa-action-card-btn"
                  data-primary
                  data-cta="upgrade_plus_monthly"
                  aria-describedby={descriptionId}
                  href={plusMonthlyHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={handlePlusMonthlyAnchor}
                >
                  <span>{t('Upgrade to Plus Monthly')}</span>
                </a>
              ) : (
                <Button
                  variant="plain"
                  type="button"
                  className="om-sa-deliverable-btn om-sa-action-card-btn"
                  data-primary
                  data-cta="upgrade_plus_monthly"
                  aria-describedby={descriptionId}
                  onClick={handlePlusMonthlyButton}
                >
                  <span>{t('Upgrade to Plus Monthly')}</span>
                </Button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
