// Development only. Reuse the cloud's loopback sign-in contract. The browser
// owns the exchange and its HttpOnly session, even across Vite restarts.
import {
  DESKTOP_HANDOFF_EXCHANGE_PATH,
  DESKTOP_HANDOFF_START_PATH,
  isValidDesktopLoopbackRedirectUri,
} from '../shared/desktop-auth-handoff.ts';

export const DEV_CALLBACK_PATH = '/__dev-auth/callback';
const ATTEMPT_KEY = 'studio.dev.sign-in';
const MAX_LOGIN_MS = 10 * 60 * 1000;

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export async function beginDevLogin(target: string, redirectUri: string, returnTo: string, storage: Storage) {
  if (!isValidDesktopLoopbackRedirectUri(redirectUri)) throw new Error('Expected a local Studio callback');
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const state = crypto.randomUUID();
  const url = new URL(DESKTOP_HANDOFF_START_PATH, target);
  url.search = new URLSearchParams({
    code_challenge: base64url(new Uint8Array(digest)),
    code_challenge_method: 'S256',
    redirect_uri: redirectUri,
    state,
  }).toString();
  storage.setItem(ATTEMPT_KEY, JSON.stringify({ state, verifier, redirectUri, returnTo, expires: Date.now() + MAX_LOGIN_MS }));
  return url.href;
}

export async function finishDevLogin(callback: URL, storage: Storage, exchange: typeof fetch) {
  const attempt = JSON.parse(storage.getItem(ATTEMPT_KEY) ?? 'null');
  const code = callback.searchParams.get('code');
  const redirectUri = callback.origin + DEV_CALLBACK_PATH;
  if (!code || !attempt || attempt.state !== callback.searchParams.get('state')
    || attempt.redirectUri !== redirectUri || callback.pathname !== DEV_CALLBACK_PATH
    || attempt.expires <= Date.now()) throw new Error('Invalid or expired sign-in attempt');
  storage.removeItem(ATTEMPT_KEY);
  const response = await exchange(DESKTOP_HANDOFF_EXCHANGE_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, codeVerifier: attempt.verifier, redirectUri }),
  });
  if (!response.ok || (await response.json()).ok !== true) throw new Error('Sign-in failed');
  const destination = new URL(attempt.returnTo, callback.origin);
  if (destination.origin !== callback.origin) throw new Error('Expected a local return path');
  return destination.href;
}

export async function runDevLogin() {
  const current = new URL(location.href);
  const { target, returnTo } = document.body.dataset;
  if (current.pathname === DEV_CALLBACK_PATH) {
    history.replaceState(null, '', DEV_CALLBACK_PATH);
    location.replace(await finishDevLogin(current, sessionStorage, fetch));
  } else if (target && returnTo) {
    location.replace(await beginDevLogin(target, location.origin + DEV_CALLBACK_PATH, decodeURIComponent(returnTo), sessionStorage));
  }
}
