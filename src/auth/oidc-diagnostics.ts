import { createHmac, randomUUID } from 'node:crypto';
import { isUuid } from '../../shared/project-validation.ts';
import type { AppConfig } from '../infra/config.ts';
import { createLogger } from '../infra/logger.ts';
import { clearCookie, isHttpsOrigin, resolveTrackingAttestationSecret, serializeCookie } from './session.ts';
import { timingSafeStringEqual } from './store.ts';
import type { V2AuthJourneyTransport } from '../../tracking/v2/auth-journey-enums.ts';

type Mode = 'interactive' | 'silent';
type FailureReason =
  | 'start_failed'
  | 'transaction_missing_or_expired'
  | 'transaction_store_failed'
  | 'state_failed'
  | 'binding_failed'
  | 'authorization_failed'
  | 'discovery_failed'
  | 'exchange_failed'
  | 'id_token_failed'
  | 'identity_failed'
  | 'session_write_failed'
  | 'return_probe_failed';

export type OidcProbeJourneyEvent = {
  journeyId: string;
  stage: 'first_probe_succeeded';
  transport: V2AuthJourneyTransport;
};

// AMR alone emits signin_finished. Keep operational failures out of the login denominator
// and out of request loggers that enrich records with request or session identifiers.
const log = createLogger();
function report(mode: Mode, attemptId: string, reason: FailureReason) {
  log.warn('oidc_client_failure', { mode, attempt_id: attemptId, reason });
}

export const OIDC_PROBE_COOKIE = 'om_oidc_probe';
const PROBE_TTL_SEC = 60;

function signature(config: AppConfig, value: string) {
  return createHmac('sha256', resolveTrackingAttestationSecret(config))
    .update('oidc-return-probe:' + value).digest('base64url');
}

export class OidcAttempt {
  id: string = randomUUID();
  journeyId?: string;
  trackingSuppressed = false;
  transport: V2AuthJourneyTransport = 'oidc_redirect';
  readonly mode: Mode;
  reason: FailureReason = 'state_failed';

  constructor(silent: boolean) {
    this.mode = silent ? 'silent' : 'interactive';
  }

  failed(reason = this.reason) {
    report(this.mode, this.id, reason);
  }

  // This short-lived marker carries no authority. It distinguishes a failed return
  // from an ordinary signed-out visitor, even when the session cookie is missing.
  probeCookie(config: AppConfig) {
    if (this.trackingSuppressed || !this.journeyId) return undefined;
    const value = [this.mode, this.id, Date.now() + PROBE_TTL_SEC * 1000, this.journeyId, this.transport].join('.');
    return serializeCookie(OIDC_PROBE_COOKIE, value + '.' + signature(config, value), {
      secure: isHttpsOrigin(config.APP_PUBLIC_ORIGIN), maxAgeSec: PROBE_TTL_SEC,
    });
  }
}

/** Observe an existing Studio session check. Never accept a caller-supplied log identifier. */
export function finishOidcProbe(
  config: AppConfig,
  cookies: Record<string, string>,
  authenticated: boolean,
  onJourneyStage?: (event: OidcProbeJourneyEvent) => void,
) {
  const marker = cookies[OIDC_PROBE_COOKIE];
  if (!marker) return;
  const parts = marker.split('.');
  const [mode, id, expires] = parts;
  const legacyMac = parts.length === 4 ? parts[3] : undefined;
  const journeyId = parts.length === 6 ? parts[3] : undefined;
  const markerTransport = parts.length === 6 ? parts[4] : undefined;
  const mac = parts.length === 6 ? parts[5] : legacyMac;
  const legacyTransport = markerTransport === 'google_onetap'
    ? 'onetap'
    : markerTransport === 'google_oauth'
      ? (mode === 'silent' ? 'oidc_silent' : 'oidc_redirect')
      : markerTransport;
  const validMarker = Number(expires) > Date.now() && (
    (parts.length === 4 && mac && timingSafeStringEqual(mac, signature(config, [mode, id, expires].join('.')))) ||
    (parts.length === 6 && mac && journeyId && markerTransport && timingSafeStringEqual(mac, signature(config, [mode, id, expires, journeyId, markerTransport].join('.'))))
  );
  if (!authenticated && (mode === 'interactive' || mode === 'silent') && isUuid(id) && validMarker) {
    report(mode, id, 'return_probe_failed');
  }
  if (authenticated && isUuid(journeyId) && legacyTransport && ['oidc_redirect', 'oidc_popup', 'oidc_silent', 'onetap'].includes(legacyTransport) && validMarker) {
    onJourneyStage?.({ journeyId, stage: 'first_probe_succeeded', transport: legacyTransport as V2AuthJourneyTransport });
  }
  return clearCookie(OIDC_PROBE_COOKIE, isHttpsOrigin(config.APP_PUBLIC_ORIGIN));
}
