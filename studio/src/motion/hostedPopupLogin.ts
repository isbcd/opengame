import { claimHostedPopup, hostedPopupApi } from '../utils/hostedPopup';
import { publicUrl } from '../utils/publicBase';
import { cancelAuthPendingIntent } from './authRecoveryStore';
import { markOdSilentSignInResolved, odSilentSignInFrame, silentSignInFrameUrl } from './odSilentSignIn';
import { createAuthPopupAttemptId, openAuthPopup } from './popupAuth';
import { dispatchPrivateAccountChanged, subscribePrivateAccountChanged } from './swrCache';

interface Options {
  signal?: AbortSignal;
  onDisconnect?: () => void;
  beforeRedirect?: () => void;
  redirect?: (url: string) => void;
  complete?: () => void;
}

async function readAccount(api: string, signal: AbortSignal) {
  const response = await fetch(api + '/api/auth/account/resolve', {
    credentials: 'include', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  });
  const account = response.ok && (await response.json())?.current;
  if (typeof account?.appUserId !== 'string' || !account.appUserId || typeof account.sessionId !== 'string' || !account.sessionId) {
    throw new Error('No active account');
  }
  return { appUserId: account.appUserId, sessionId: account.sessionId };
}

/** Start in the click handler, before any asynchronous work can consume browser activation. */
export async function startHostedPopupLogin(loginUrl: string, options: Options = {}) {
  const api = hostedPopupApi;
  if (!api || options.signal?.aborted) return;
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort();
  const id = 'studio_' + createAuthPopupAttemptId();
  const url = new URL(loginUrl, location.origin);
  url.searchParams.set('prompt', 'login');
  let current = () => !signal.aborted;
  const fallback = () => {
    if (!current()) return;
    abort();
    options.beforeRedirect?.();
    cancelAuthPendingIntent();
    const destination = url.pathname + url.search;
    if (options.redirect) options.redirect(destination);
    else window.location.assign(destination);
  };
  let disconnected = false;
  let timer: number | undefined;
  const ready = async () => {
    if (!current()) return false;
    const response = await fetch(publicUrl('/auth/session'), {
      headers: { 'x-studio-popup-id': id }, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    return response.ok && (await response.json()).popupReady === true && current();
  };
  options.signal?.addEventListener('abort', abort, { once: true });
  const unsubscribe = subscribePrivateAccountChanged(abort);
  try {
    current = claimHostedPopup(abort, signal);
    markOdSilentSignInResolved();
    cancelAuthPendingIntent();
    const popup = new URL(url);
    popup.searchParams.set('popup', '1');
    const outcome = await openAuthPopup(popup.href, {
      attemptId: id, signal, requireWindowSource: true, timeoutMs: 9 * 60_000,
      verifySessionOnClose: ready, focusVerifyCooldownMs: 0,
      onPopupDisconnected: () => {
        disconnected = true;
        options.onDisconnect?.();
      },
    });
    if (!current() || outcome.kind === 'closed' || outcome.kind === 'cancelled') return;
    // A manually closed window is indistinguishable from a COOP disconnect. Keep
    // listening for completion, but never navigate a user away after dismissal.
    if (disconnected && outcome.kind === 'timeout') return;
    if (outcome.kind !== 'success') return fallback();
    timer = window.setTimeout(fallback, 40_000);
    if (!outcome.verifiedViaSession && !await ready()) return fallback();
    const expected = await readAccount(api, signal);
    if (!current()) return;
    if (!await odSilentSignInFrame.run(silentSignInFrameUrl(id), 12_000, signal, id)) return fallback();
    const actual = await readAccount(api, signal);
    if (actual.appUserId !== expected.appUserId || actual.sessionId !== expected.sessionId) return fallback();
    const { syncHostedAccountAfterSignIn } = await import('./AccountSettings');
    if (!current()) return;
    const confirmed = await syncHostedAccountAfterSignIn(account => current() && account.appUserId === actual.appUserId);
    if (!confirmed) return fallback();
    if (!current()) return;
    abort();
    cancelAuthPendingIntent();
    dispatchPrivateAccountChanged(false);
    options.complete?.();
  } catch {
    fallback();
  } finally {
    window.clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
    unsubscribe();
    abort();
  }
}
