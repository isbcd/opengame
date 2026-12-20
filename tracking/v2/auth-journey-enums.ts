export const V2_AUTH_JOURNEY_STAGES = [
  'entry_start',
  'oidc_begin',
  'callback_received',
  'code_exchanged',
  'session_established',
  'first_probe_succeeded',
] as const;
export type V2AuthJourneyStage = (typeof V2_AUTH_JOURNEY_STAGES)[number];
