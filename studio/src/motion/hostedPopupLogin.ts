import { claimHostedPopup, hostedPopupApi } from '../utils/hostedPopup';
import { hostedPopupClient, socialProviders, type Provider } from '../api/hostedPopup';
import { buildLoginUrl } from './accountLogin';
import { cancelAuthPendingIntent } from './authRecoveryStore';
import { markOdSilentSignInResolved, odSilentSignInFrame, silentSignInFrameUrl } from './odSilentSignIn';
import { createAuthPopupAttemptId, openAuthPopup } from './popupAuth';
import { dispatchPrivateAccountChanged, subscribePrivateAccountChanged } from './swrCache';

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

  const client = hostedPopupClient(signal);
  async function providers() {
    const data = await client.providers();
    const providers = socialProviders.filter(p => Array.isArray(data.providers) && data.providers.includes(p));
    if (!providers.length) throw new Error('No providers');
    return { providers, turnstile: { enabled: false } };
  }

  let exchanging = false;
  async function exchangeSession(expectedEmail?: string, popupId?: string) {
    if (!current() || exchanging) return;
    exchanging = true;
    const timer = window.setTimeout(fallback, 45_000);
    try {
      const expected = await client.account(expectedEmail);
      if (!current()) return;
      if (!await odSilentSignInFrame.run(silentSignInFrameUrl(popupId), 12_000, signal, popupId)) return fallback();
      const actual = await client.account(expectedEmail);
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
    const ready = async () => owns() && await client.ready(id) && owns();
    let disconnected = false;
    try {
      const outcome = await openAuthPopup(callback.href, {
        attemptId: id, signal, requireWindowSource: true, timeoutMs: 8 * 60_000,
        prepareUrl: () => client.authorization(provider, callback.href),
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
