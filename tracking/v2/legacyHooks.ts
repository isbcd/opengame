import type { V2HookId } from './enums.ts';

export const creationHooks = {
  assets_empty: 'onboarding_signin',
  template_use: 'onboarding_signin',
  studio_generate: 'onboarding_signin',
  explore_grant_float_card: 'onboarding_signin',
  signup_grant_low_warning: 'insufficient_balance_gate',
  signup_grant_exhausted: 'insufficient_balance_gate',
} satisfies Record<string, V2HookId>;
