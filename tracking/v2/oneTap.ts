import type { V2EventSpec, V2FieldSpec } from './contract.ts';

// Preserve these exact cross-surface names. No other legacy events enter the cloud protocol.
export const V2_ONETAP_EVENTS = [
  'onetap_prompt_attempt', 'onetap_prompt_observed', 'onetap_credential_received',
  'onetap_credential_discarded', 'onetap_login_success', 'onetap_login_failed',
] as const;
export type V2OneTapEvent = (typeof V2_ONETAP_EVENTS)[number];
export function isV2OneTapEvent(name: string): name is V2OneTapEvent {
  return V2_ONETAP_EVENTS.some(event => event === name);
}

const oneTapErrors = ['invalid_id_token', 'challenge_invalid', 'origin_not_allowed', 'account_banned',
    'account_frozen', 'email_domain_blocked', 'link_confirm_required', 'network_timeout',
    'auth_unavailable', 'one_tap_unavailable', 'unknown'] as const;

export const V2_ONETAP_VALUES = {
  outcome: ['displayed', 'dismissed', 'skipped', 'script_load_failed', 'suppressed_after_logout', 'challenge_failed'],
  reason: [
    'displayed', 'script_load_failed', 'suppressed_after_logout', 'browser_not_supported',
    'invalid_client', 'missing_client_id', 'opt_out_or_no_session', 'secure_http_required',
    'unregistered_origin', 'suppressed_by_user', 'unknown_reason', 'auto_cancel', 'user_cancel',
    'tap_outside', 'issuing_failed', 'credential_returned', 'cancel_called', 'flow_restarted', ...oneTapErrors,
  ],
  select_by: ['auto', 'user', 'user_1tap', 'user_2tap', 'btn', 'btn_confirm', 'btn_add_session',
    'btn_confirm_add_session', 'fedcm', 'fedcm_auto', 'unknown'],
  cancel_reason: ['hidden', 'pagehide', 'logout', 'account_changed', 'replaced', 'timeout'],
  post_login_action: ['redirect_pricing', 'in_place'],
  error_code: oneTapErrors,
} as const;

export const oneTapEnumRows = Object.entries(V2_ONETAP_VALUES).map(([key, values]) => ({
  group: 'onetap_' + key, scope: 'scoped', owner: 'opendesign', values,
} as const));

type OneTapValue<K extends keyof typeof V2_ONETAP_VALUES> = (typeof V2_ONETAP_VALUES)[K][number];
export interface OneTapProperties {
  onetap_prompt_attempt: { attempt_id: string; suppressed: boolean };
  onetap_prompt_observed: { attempt_id: string; outcome: OneTapValue<'outcome'>; reason: OneTapValue<'reason'> };
  onetap_credential_received: { attempt_id: string; select_by: OneTapValue<'select_by'> };
  onetap_credential_discarded: { attempt_id: string; cancel_reason: OneTapValue<'cancel_reason'> };
  onetap_login_success: { attempt_id: string; is_new_user: boolean; post_login_action: OneTapValue<'post_login_action'> };
  onetap_login_failed: { attempt_id: string; error_code: OneTapValue<'error_code'> };
}

function oneTapSpec(name: V2OneTapEvent, ...keys: (keyof typeof V2_ONETAP_VALUES | 'suppressed' | 'is_new_user')[]): V2EventSpec {
  const fields: Record<string, V2FieldSpec> = { attempt_id: { type: 'uuid', required: true } };
  for (const key of keys) {
    fields[key] = key === 'suppressed' || key === 'is_new_user'
      ? { type: 'boolean', required: true }
      : {
          type: 'enum', required: true, enumGroup: 'onetap_' + key,
          enumValues: V2_ONETAP_VALUES[key],
        };
  }
  return { name, priority: 'P1', emitter: 'client', owner: 'opendesign_client', requireTraceId: false, fields };
}

export const oneTapSpecs: Record<V2OneTapEvent, V2EventSpec> = {
  onetap_prompt_attempt: oneTapSpec('onetap_prompt_attempt', 'suppressed'),
  onetap_prompt_observed: oneTapSpec('onetap_prompt_observed', 'outcome', 'reason'),
  onetap_credential_received: oneTapSpec('onetap_credential_received', 'select_by'),
  onetap_credential_discarded: oneTapSpec('onetap_credential_discarded', 'cancel_reason'),
  onetap_login_success: oneTapSpec('onetap_login_success', 'is_new_user', 'post_login_action'),
  onetap_login_failed: oneTapSpec('onetap_login_failed', 'error_code'),
};
