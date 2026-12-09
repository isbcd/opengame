import { describe, expect, it } from 'vitest';
import { studioEvents, yearEndTouchpointIds } from '../../../tracking/events.ts';
import { validProperties } from '../../../tracking/core.ts';
import { yearEndAudience, yearEndExposureKey, yearEndFields, type YearEndTouchpoint } from './yearEndTracking';

describe('Year-End touchpoint tracking fields', () => {
  it('reads the viewer plan and cadence the way the touchpoints decide their offer', () => {
    expect(yearEndAudience(null)).toEqual({ plan_tier: 'unknown', plan_billing_cycle: 'unknown' });
    expect(yearEndAudience({ state: 'signed-out' })).toEqual({ plan_tier: 'guest', plan_billing_cycle: 'unknown' });
    expect(yearEndAudience({ state: 'signed-in', plan: 'go_plus', billingInterval: 'year' })).toEqual({ plan_tier: 'plus', plan_billing_cycle: 'yearly' });
    expect(yearEndAudience({ state: 'signed-in', plan: 'pro-monthly' })).toEqual({ plan_tier: 'pro', plan_billing_cycle: 'monthly' });
    expect(yearEndAudience({ state: 'signed-in', plan: 'max', billingUnavailable: true })).toEqual({ plan_tier: 'unknown', plan_billing_cycle: 'unknown' });
  });

  it('adds the campaign id only inside the campaign window', () => {
    expect(yearEndFields('ye_04', { campaign: true, targetTier: 'pro', targetInterval: 'year' })).toMatchObject({ touchpoint_id: 'ye_04', plan_tier_target: 'pro', billing_cycle: 'yearly', campaign_id: 'black_friday_2026' });
    expect(yearEndFields('ye_04', { campaign: false })).not.toHaveProperty('campaign_id');
  });

  it('keys exposures by offer, not by a later account read', () => {
    const before = yearEndFields('ye_02', { account: null, campaign: true });
    const after = yearEndFields('ye_02', { account: { state: 'signed-in', plan: 'free' }, campaign: true });
    expect(yearEndExposureKey(before)).toBe(yearEndExposureKey(after));
    expect(yearEndExposureKey(before)).not.toBe(yearEndExposureKey(yearEndFields('ye_02', { campaign: false })));
  });

  it('registers every touchpoint field on the closed view and click schemas', () => {
    for (const touchpoint of yearEndTouchpointIds.filter(id => id !== 'ye_01') as YearEndTouchpoint[]) {
      const fields = { ...yearEndFields(touchpoint, { account: { state: 'signed-in', plan: 'max', billingInterval: 'year' }, campaign: true, targetTier: 'ultra', targetInterval: 'year' }), offer_variant: 'annual_max' as const };
      expect(validProperties(studioEvents, 'surface_view', { page_name: 'creative_studio', area: 'model_picker', element: 'upgrade', ...fields })).toBe(true);
      expect(validProperties(studioEvents, 'ui_click', { page_name: 'creative_studio', area: 'sidebar', element: 'open_pricing', ...fields })).toBe(true);
    }
  });
});
