import { claimHostedPopup, hostedPopupApi } from '../utils/hostedPopup';
import { publicUrl } from '../utils/publicBase';
import { buildLoginUrl } from './accountLogin';
import { cancelAuthPendingIntent } from './authRecoveryStore';
import { markOdSilentSignInResolved, odSilentSignInFrame, silentSignInFrameUrl } from './odSilentSignIn';
import { createAuthPopupAttemptId, openAuthPopup } from './popupAuth';
import { dispatchPrivateAccountChanged, subscribePrivateAccountChanged } from './swrCache';

const providerOrigins = {
  google: 'https://accounts.google.com',
  github: 'https://github.com',
  apple: 'https://appleid.apple.com',
};
type Provider = keyof typeof providerOrigins;

interface Options {
  returnTo: string;
  hookId: string;
  entryId?: string;
  disconnect: () => void;
  beforeRedirect: () => void;
  complete: () => void;
  cancel: () => void;
}

/** Own a single guest dialog, including any later silent exchange or redirect. */
export function beginStudioLogin(options: Options) {
  const api = hostedPopupApi;
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort();
  const cancel = () => {
    if (signal.aborted) return;
    abort();
    options.cancel();
  };
  let current = () => !signal.aborted;
  const fallback = () => {
    if (!current()) return;
    abort();
    options.beforeRedirect();
    cancelAuthPendingIntent();
    window.location.assign(buildLoginUrl(options.returnTo, options));
  };
  try {
    if (!api) throw new Error('Login unavailable');
    current = claimHostedPopup(cancel, signal);
  } catch {
    queueMicrotask(fallback);
  }
  markOdSilentSignInResolved();
  cancelAuthPendingIntent();
  const unsubscribe = subscribePrivateAccountChanged(cancel);
  const deadline = window.setTimeout(cancel, 10 * 60_000);
  signal.addEventListener('abort', () => {
    unsubscribe();
    window.clearTimeout(deadline);
  }, { once: true });

  async function request(path: string, body?: object) {
    if (!api || !current()) throw new Error('Login unavailable');
    const response = await fetch(api + path, {
      credentials: 'include', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    if (!response.ok || !current()) throw new Error('Login unavailable');
    return response.json();
  }

  async function providers() {
    const data = await request('/api/v1/auth/providers');
    const providers = (Object.keys(providerOrigins) as Provider[]).filter(p => Array.isArray(data.providers) && data.providers.includes(p));
    if (!providers.length) throw new Error('No providers');
    return { providers, turnstile: { enabled: false } };
  }

  async function readAccount(expectedEmail?: string) {
    const { current: account } = await request('/api/auth/account/resolve');
    if (typeof account?.appUserId !== 'string' || !account.appUserId || typeof account.sessionId !== 'string' || !account.sessionId ||
        (expectedEmail !== undefined && (!expectedEmail.trim() || account.email?.trim().toLowerCase() !== expectedEmail.trim().toLowerCase()))) {
      throw new Error('No matching account');
    }
    return { appUserId: account.appUserId, sessionId: account.sessionId };
  }

  let exchanging = false;
  async function exchangeSession(expectedEmail?: string, popupId?: string) {
    if (!current() || exchanging) return;
    exchanging = true;
    const timer = window.setTimeout(fallback, 45_000);
    try {
      const expected = await readAccount(expectedEmail);
      if (!current()) return;
      if (!await odSilentSignInFrame.run(silentSignInFrameUrl(popupId), 12_000, signal, popupId)) return fallback();
      const actual = await readAccount(expectedEmail);
      if (actual.appUserId !== expected.appUserId || actual.sessionId !== expected.sessionId) return fallback();
      const { syncHostedAccountAfterSignIn } = await import('./AccountSettings');
      if (!current()) return;
      const confirmed = await syncHostedAccountAfterSignIn(account => current() && account.appUserId === actual.appUserId);
      if (!confirmed) return fallback();
      if (!current()) return;
      abort();
      cancelAuthPendingIntent();
      dispatchPrivateAccountChanged(false);
      options.complete();
    } catch {
      fallback();
    } finally {
      window.clearTimeout(timer);
    }
  }

  let activeId: string | undefined;
  async function popup(provider: Provider) {
    if (!current() || exchanging) return;
    const id = 'studio_' + createAuthPopupAttemptId();
    activeId = id;
    const owns = () => current() && activeId === id;
    const callback = new URL(buildLoginUrl(options.returnTo, { ...options, popup: true, popupAttemptId: id }), location.origin);
    callback.searchParams.set('prompt', 'none');
    const ready = async () => {
      if (!owns()) return false;
      const response = await fetch(publicUrl('/auth/session'), {
        headers: { 'x-studio-popup-id': id }, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
      return response.ok && (await response.json()).popupReady === true && owns();
    };
    let disconnected = false;
    try {
      const outcome = await openAuthPopup(callback.href, {
        attemptId: id, signal, requireWindowSource: true, timeoutMs: 8 * 60_000,
        prepareUrl: async () => {
          const result = await request('/api/auth/sign-in/social', { provider, callbackURL: callback.href });
          const url = new URL(result.url);
          if (!owns() || url.origin !== providerOrigins[provider] || url.username || url.password) throw new Error('Invalid provider');
          return url.href;
        },
        verifySessionOnClose: ready, focusVerifyCooldownMs: 0,
        onPopupDisconnected: () => { disconnected = true; options.disconnect(); },
      });
      if (!owns()) return;
      if (outcome.kind === 'cancelled' || outcome.kind === 'closed' || (outcome.kind === 'timeout' && disconnected)) {
        options.disconnect();
        return;
      }
      if (outcome.kind !== 'success' || (!outcome.verifiedViaSession && !await ready())) return fallback();
      if (owns()) await exchangeSession(undefined, id);
    } catch {
      if (owns()) fallback();
    }
  }

  return { signal, current, abort, fallback, providers, popup, exchange: (expectedEmail: string) => exchangeSession(expectedEmail) };
}
