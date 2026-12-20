import { createHmac, randomUUID } from 'node:crypto';
import { isUuid } from '../../shared/project-validation.ts';
import { sanitizeV2EntityId } from '../../tracking/v2/contract.ts';
import type { AppConfig } from '../infra/config.ts';
import {
  ONETAP_JOURNEY_COOKIE_PREFIX,
  ONETAP_CTX_TTL_SEC,
  clearCookie,
  isHttpsOrigin,
  oneTapJourneyCookieName,
  resolveTrackingAttestationSecret,
  serializeCookie,
} from './session.ts';
import { timingSafeStringEqual } from './store.ts';

export type OneTapJourneyBinding = { journeyId?: string; attemptId?: string };

function signature(secret: string, challengeId: string, payload: string): string {
  return createHmac('sha256', secret).update(`onetap-journey:${challengeId}:${payload}`).digest('base64url');
}

export function createOneTapJourneyId(): string {
  return randomUUID();
}

export function createOneTapJourneyIdUnlessSuppressed(
  dnt: string | undefined,
  gpc: string | undefined,
  tracking: string | undefined,
): string | undefined {
  return dnt === '1' || gpc === '1' || tracking === 'off' ? undefined : createOneTapJourneyId();
}

export function oneTapJourneyCookie(config: AppConfig, challengeId: string, journeyId: string, attemptId: string): string {
  const payload = Buffer.from(JSON.stringify({ journeyId, attemptId }), 'utf8').toString('base64url');
  const value = `${payload}.${signature(resolveTrackingAttestationSecret(config), challengeId, payload)}`;
  return serializeCookie(oneTapJourneyCookieName(challengeId), value, {
      httpOnly: true,
      secure: isHttpsOrigin(config.APP_PUBLIC_ORIGIN),
      sameSite: 'Lax',
      path: '/auth',
      maxAgeSec: ONETAP_CTX_TTL_SEC,
  });
}

export function readOneTapJourney(
  config: AppConfig,
  challengeId: string,
  value: string | undefined,
): OneTapJourneyBinding {
  if (!value) return {};
  const [payload, mac] = value.split('.');
  if (!payload || !mac || !timingSafeStringEqual(mac, signature(resolveTrackingAttestationSecret(config), challengeId, payload))) return {};
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { journeyId?: unknown; attemptId?: unknown };
    return {
      ...(typeof parsed.journeyId === 'string' && isUuid(parsed.journeyId) ? { journeyId: parsed.journeyId } : {}),
      ...(typeof parsed.attemptId === 'string' ? { attemptId: sanitizeV2EntityId(parsed.attemptId) } : {}),
    };
  } catch {
    // fail-open: malformed client cookie is treated as an absent journey binding.
    return {};
  }
}

export function readOneTapJourneyCookie(config: AppConfig, challengeId: string, cookies: Record<string, string>): OneTapJourneyBinding {
  return readOneTapJourney(config, challengeId, cookies[oneTapJourneyCookieName(challengeId)]);
}

export function clearOneTapJourney(config: AppConfig, challengeId: string): string {
  return clearCookie(oneTapJourneyCookieName(challengeId), isHttpsOrigin(config.APP_PUBLIC_ORIGIN), '/auth');
}

export function isOneTapJourneyCookie(name: string): boolean {
  return name.startsWith(ONETAP_JOURNEY_COOKIE_PREFIX);
}

export function clearOneTapJourneyCookies(config: AppConfig, cookies: Record<string, string>): string[] {
  return Object.keys(cookies).filter(isOneTapJourneyCookie).map(name => clearCookie(name, isHttpsOrigin(config.APP_PUBLIC_ORIGIN), '/auth'));
}
