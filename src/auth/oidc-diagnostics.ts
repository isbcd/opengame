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
  hookId?: string;
  entryId?: string;
  attemptId?: string;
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

function encodeProbePart(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function decodeProbePart(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return Buffer.from(value, 'base64url').toString('utf8');
}

export class OidcAttempt {
  id: string = randomUUID();
  journeyId?: string;
  hookId?: string;
  entryId?: string;
  attemptId?: string;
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
    const metadata = [this.hookId, this.entryId, this.attemptId];
    const valueParts = [this.mode, this.id, Date.now() + PROBE_TTL_SEC * 1000, this.journeyId, this.transport];
    if (metadata.some(Boolean)) valueParts.push(...metadata.map(value => value ? encodeProbePart(value) : ''));
    const value = valueParts.join('.');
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
  trackingSuppressed = false,
) {
  const marker = cookies[OIDC_PROBE_COOKIE];
  if (!marker) return;
  const parts = marker.split('.');
  const [mode, id, expires] = parts;
  const legacyMac = parts.length === 4 ? parts[3] : undefined;
  const journeyId = parts.length === 6 ? parts[3] : undefined;
  const markerTransport = parts.length === 6 ? parts[4] : undefined;
  const extended = parts.length === 9;
  const extendedTransport = extended ? parts[4] : undefined;
  const mac = extended ? parts[8] : parts.length === 6 ? parts[5] : legacyMac;
  const extendedJourneyId = extended ? parts[3] : journeyId;
  const extendedHookId = extended ? decodeProbePart(parts[5]) : undefined;
  const extendedEntryId = extended ? decodeProbePart(parts[6]) : undefined;
  const extendedAttemptId = extended ? decodeProbePart(parts[7]) : undefined;
  const legacyTransport = markerTransport === 'google_onetap'
    ? 'onetap'
    : markerTransport === 'google_oauth'
      ? (mode === 'silent' ? 'oidc_silent' : 'oidc_redirect')
      : markerTransport;
  const validMarker = Number(expires) > Date.now() && (
    (parts.length === 4 && mac && timingSafeStringEqual(mac, signature(config, [mode, id, expires].join('.')))) ||
    (parts.length === 6 && mac && journeyId && markerTransport && timingSafeStringEqual(mac, signature(config, [mode, id, expires, journeyId, markerTransport].join('.')))) ||
    (extended && mac && extendedJourneyId && extendedTransport && timingSafeStringEqual(mac, signature(config, parts.slice(0, 8).join('.'))))
  );
  if (!trackingSuppressed && !authenticated && (mode === 'interactive' || mode === 'silent') && isUuid(id) && validMarker) {
    report(mode, id, 'return_probe_failed');
  }
  const probeJourneyId = extendedJourneyId ?? journeyId;
  const probeTransport = extendedTransport ?? legacyTransport;
  if (!trackingSuppressed && authenticated && isUuid(probeJourneyId) && probeTransport && ['oidc_redirect', 'oidc_popup', 'oidc_silent', 'onetap'].includes(probeTransport) && validMarker) {
    onJourneyStage?.({
      journeyId: probeJourneyId,
      stage: 'first_probe_succeeded',
      transport: probeTransport as V2AuthJourneyTransport,
      ...(extendedHookId ? { hookId: extendedHookId } : {}),
      ...(extendedEntryId ? { entryId: extendedEntryId } : {}),
      ...(extendedAttemptId ? { attemptId: extendedAttemptId } : {}),
    });
  }
  return clearCookie(OIDC_PROBE_COOKIE, isHttpsOrigin(config.APP_PUBLIC_ORIGIN));
}
