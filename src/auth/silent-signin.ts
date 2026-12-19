import { serializeCookie } from './session.ts';
import { sha256Hex } from './store.ts';

export const HANDOFF_SILENT_PREFIX = 's.h.';
export const SILENT_SIGNIN_COOKIE_PREFIX = 'om_oidc_silent_';
export const SILENT_SIGNIN_COOKIE_MAX_AGE_SEC = 120;
export const HANDOFF_COOKIE_PREFIX = SILENT_SIGNIN_COOKIE_PREFIX + 'handoff_';

export function silentSignInCookieName(state: string): string {
  const prefix = state.startsWith(HANDOFF_SILENT_PREFIX) ? HANDOFF_COOKIE_PREFIX : SILENT_SIGNIN_COOKIE_PREFIX;
  return prefix + sha256Hex(state).slice(0, 16);
}

export function silentSignInCookie(state: string, tx: string, secure: boolean): string {
  return serializeCookie(silentSignInCookieName(state), encodeURIComponent(JSON.stringify({ tx })), {
    httpOnly: true, secure, sameSite: 'Lax', path: '/auth', maxAgeSec: SILENT_SIGNIN_COOKIE_MAX_AGE_SEC,
  });
}
