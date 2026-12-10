// Commercial browsing only; feature gates and explicit account actions are not experiment entries.
export const pricingExperimentHooks = [
  'header_pricing', 'bf_banner', 'explore_bf_hero', 'explore_bf_grid', 'model_hub_bf_pill',
] as const;

export type PricingExperimentHook = typeof pricingExperimentHooks[number];

export function isPricingExperimentHook(value: unknown): value is PricingExperimentHook {
  return typeof value === 'string' && (pricingExperimentHooks as readonly string[]).includes(value);
}

export const pricingExperimentId = 'opengame_pricing_first_v1';

export const pricingSurfaces = ['header', 'sidebar', 'other', 'unknown'] as const;
export type PricingSurface = typeof pricingSurfaces[number];
export const pricingCampaignStates = ['inactive', 'active', 'preview', 'unknown'] as const;
export type PricingCampaignState = typeof pricingCampaignStates[number];

export const pricingRolloutStates = ['config_unavailable', 'remote_off', 'local_off', 'entry_ineligible', 'before_window', 'after_window',
  'version_unknown', 'version_excluded', 'device_unknown', 'out_of_rollout', 'assigned'] as const;
export type PricingRolloutState = typeof pricingRolloutStates[number];
