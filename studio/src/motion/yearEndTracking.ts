import { useCallback, useEffect, useRef } from 'react';
import type { AccountSummary } from '../../../shared/provider-directory';
import type { yearEndTouchpointIds } from '../../../tracking/events.ts';
import { YEAR_END_CAMPAIGN } from './campaignAttribution';
import { send, type Fields } from './reporting';
import { normalizePlanTier, resolveBillingInterval } from './yearEndFlagships';

/**
 * Year-End commercialization touchpoint tracking (PR #740, touchpoints 02–12).
 *
 * Every touchpoint reports the same three steps on the existing v1 events, so one PostHog funnel can be split by
 * `touchpoint_id`, the viewer's plan (`plan_tier` + `plan_billing_cycle`) and the recommended offer:
 *   1. exposure  — `surface_view` once per touchpoint mount (or per changed offer), with a fresh `entry_id`;
 *   2. click     — `ui_click` with the same fields and the click's `entry_id` / `hook_id` / `destination`;
 *   3. outcome   — the existing `entitlement_refresh_result` (checkout return) and plans-dialog / Pricing events,
 *                  joined to the click by `entry_id`.
 * `campaign_id` is present only while the campaign window is active, exactly as on the Pricing link, so clicks join
 * Pricing visits and payments. Field values mirror Tracking v2 (`element_viewed` / `element_clicked`, AMR
 * `plan_tier_target` / `billing_cycle`); see the PR's v1 → v2 mapping table.
 */
export type YearEndTouchpoint = Exclude<(typeof yearEndTouchpointIds)[number], 'ye_01'>;
export type YearEndTargetTier = 'plus' | 'pro' | 'max' | 'ultra';
export type YearEndFields = Pick<Fields<'ui_click'>,
  'touchpoint_id' | 'plan_tier' | 'plan_billing_cycle' | 'plan_tier_target' | 'billing_cycle' | 'offer_variant' | 'campaign_id'>;

/** Tracking v2 `billing_cycle` values for the account summary's billing interval. */
const BILLING_CYCLE = { month: 'monthly', year: 'yearly', unknown: 'unknown' } as const;

type AccountLike = Pick<AccountSummary, 'state' | 'plan' | 'billingInterval' | 'billingUnavailable'> | null | undefined;

/** The viewer's current plan and cadence, from the account summary the touchpoint already reads. */
export function yearEndAudience(account: AccountLike): Pick<YearEndFields, 'plan_tier' | 'plan_billing_cycle'> {
  if (!account) return { plan_tier: 'unknown', plan_billing_cycle: 'unknown' };
  if (account.state !== 'signed-in') return { plan_tier: 'guest', plan_billing_cycle: 'unknown' };
  if (account.billingUnavailable) return { plan_tier: 'unknown', plan_billing_cycle: 'unknown' };
  return {
    plan_tier: normalizePlanTier(account.plan) ?? 'unknown',
    plan_billing_cycle: BILLING_CYCLE[resolveBillingInterval(account) ?? 'unknown'],
  };
}

export function yearEndFields(touchpoint: YearEndTouchpoint, options: {
  account?: AccountLike;
  /** The cached gateway plan, used while the account summary has not loaded yet. */
  fallbackPlan?: string | null;
  campaign: boolean;
  targetTier?: YearEndTargetTier;
  targetInterval?: 'month' | 'year';
}): YearEndFields {
  return {
    touchpoint_id: touchpoint,
    ...yearEndAudience(options.account),
    ...(!options.account && normalizePlanTier(options.fallbackPlan ?? undefined) ? { plan_tier: normalizePlanTier(options.fallbackPlan ?? undefined)! } : {}),
    ...(options.targetTier ? { plan_tier_target: options.targetTier } : {}),
    ...(options.targetInterval ? { billing_cycle: BILLING_CYCLE[options.targetInterval] } : {}),
    ...(options.campaign ? { campaign_id: YEAR_END_CAMPAIGN } : {}),
  };
}

/**
 * Reports a touchpoint's exposure once while `key` stays the same: a new key (another offer, the campaign starting or
 * ending) counts as a new exposure. `enabled=false` resets, so hiding and showing again counts.
 *
 * Returns `afterExposure(fn)`: runs `fn` now if the exposure has been reported, otherwise right after it is. Entries
 * that replace their id after a click rotate through it, so an exposure that waits for the account read still carries
 * the id the click reported.
 */
export function useYearEndExposure(enabled: boolean, key: string, report: () => void) {
  const reported = useRef<string | null>(null);
  const latest = useRef(report);
  latest.current = report;
  const pending = useRef<Array<() => void>>([]);
  useEffect(() => {
    if (!enabled) { reported.current = null; return; }
    if (reported.current === key) return;
    reported.current = key;
    latest.current();
    for (const fn of pending.current.splice(0)) fn();
  }, [enabled, key]);
  return useCallback((fn: () => void) => {
    if (reported.current !== null) fn();
    else pending.current.push(fn);
  }, []);
}

/** Exposure of a touchpoint rendered by a render function rather than a component of its own. */
export function YearEndExposure({ exposureKey, report }: { exposureKey: string; report: () => void }) {
  useYearEndExposure(true, exposureKey, report);
  return null;
}

/** What makes a new exposure: another offer or the campaign switching. A later, fuller account read alone does not. */
export const yearEndExposureKey = (fields: YearEndFields, variant = '') =>
  [fields.touchpoint_id, variant, fields.plan_tier_target ?? '', fields.billing_cycle ?? '', fields.campaign_id ?? ''].join('|');

export function reportYearEndView(
  page: NonNullable<Fields<'surface_view'>['page_name']>,
  area: NonNullable<Fields<'surface_view'>['area']>,
  element: NonNullable<Fields<'surface_view'>['element']>,
  fields: YearEndFields & Pick<Fields<'surface_view'>, 'hook_id' | 'entry_id' | 'studio_id' | 'modality'>,
) {
  send('surface_view', { page_name: page, area, element, ...fields });
}

export function reportYearEndClick(
  page: NonNullable<Fields<'ui_click'>['page_name']>,
  area: NonNullable<Fields<'ui_click'>['area']>,
  element: NonNullable<Fields<'ui_click'>['element']>,
  fields: YearEndFields & Pick<Fields<'ui_click'>, 'hook_id' | 'entry_id' | 'destination' | 'interaction_method' | 'studio_id' | 'modality' | 'expanded'>,
) {
  send('ui_click', { page_name: page, area, element, ...fields });
}

export const interactionMethod = (event: { detail: number }) => (event.detail === 0 ? 'keyboard' as const : 'pointer' as const);
