import { motionLaneEnabled } from '../utils/motionLane';
import { useSyncExternalStore } from 'react';
import { isDesktopApp } from '../utils/platformHost';
import { isCloudWebMode, isEntitlementModalOpen } from './entitlementModalBus';
import { isEmbeddedAuthEnabled } from '../utils/cloudRuntime';
import { isBrowserTrackingSuppressed } from './tracking';
import { getBrowserTrackingDeviceId } from './trackingDeviceId';
import { apiPath, readPublicBase } from '../../../shared/public-base';
import { safeSessionStorage } from '../utils/safeStorage';
import { expectDraftCarry } from '../utils/draftCarry';

/**
 * Background OpenDesign session sync for hosted Studio.
 *
 * Hosted Studio signs in through the OpenDesign account service. When the first account read of a page load
 * finds a signed-out visitor, Studio keeps the page visible, shows a syncing avatar, holds Google One Tap and
 * runs one `prompt=none` sign-in in a hidden same-origin frame:
 *
 * - With an OpenDesign session the frame's callback sets the Studio session cookie, so the next account read
 *   is signed in and the avatar appears without navigating the page.
 * - Without one (or after {@link OD_SILENT_SIGNIN_TIMEOUT_MS}) Studio shows its normal signed-out state, and
 *   Google One Tap may prompt as before.
 *
 * Product accounts stay decoupled: signing out of Studio opts this browser out of both the sync and One Tap
 * until the user signs in again.
 */

/** Set after a confirmed Studio sign-out; cleared by the next signed-in account summary. */
export const OD_SILENT_SIGNIN_OPT_OUT_KEY = 'om_od_silent_signin_opt_out' as const;
/** Lightweight same-origin landing page for the hidden frame (served by the auth routes). */
export const OD_SILENT_SIGNIN_COMPLETE_PATH = '/auth/silent-complete' as const;
export const OD_SILENT_SIGNIN_TIMEOUT_MS = 5000;
const AUTOMATED_AGENT_RE = /bot|crawler|spider|crawling|headless|lighthouse/i;

let initialResolutionHandled = false;
let inflight: Promise<boolean> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function readStorage(key: string): string | null | undefined {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return undefined;
  }
}

function writeStorage(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage unavailability; the sync simply runs again next time.
  }
}

function isEligibleEnvironment(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (window.parent !== window) return false;
  if (isDesktopApp()) return false;
  if (!isCloudWebMode()) return false;
  const nav = window.navigator as Navigator & { webdriver?: boolean };
  if (nav.webdriver || AUTOMATED_AGENT_RE.test(nav.userAgent ?? '')) return false;
  return true;
}

/** True after the user signed out of Studio and has not signed in again. */
export function isOdSilentSignInOptedOut(): boolean {
  if (typeof window === 'undefined') return false;
  const flag = readStorage(OD_SILENT_SIGNIN_OPT_OUT_KEY);
  return flag === '1' || (motionLaneEnabled() && (flag === undefined || readStorage(LOGOUT_PENDING) !== null));
}

export function silentSignInFrameUrl(): string {
  const params = new URLSearchParams({ returnTo: OD_SILENT_SIGNIN_COMPLETE_PATH, prompt: 'none', hook_id: 'silent_sync' });
  const deviceId = typeof window !== 'undefined' && !isBrowserTrackingSuppressed()
    ? getBrowserTrackingDeviceId()
    : undefined;
  if (deviceId) params.set('device_id', deviceId);
  // On the merged host the sign-in routes sit under its sign-in prefix; elsewhere this is the same path.
  return apiPath(`/auth/login?${params.toString()}`);
}

/** Loads the silent sign-in in a hidden frame; settles when the frame finishes or the timeout elapses. */
export const odSilentSignInFrame = {
  run(url: string, timeoutMs: number): Promise<boolean> {
    return new Promise(resolve => {
      const frame = document.createElement('iframe');
      frame.hidden = true;
      frame.tabIndex = -1;
      frame.title = 'OpenDesign session sync';
      frame.setAttribute('aria-hidden', 'true');
      let timer: number | undefined;
      const finish = (authenticated: boolean) => {
        window.clearTimeout(timer);
        frame.remove();
        resolve(authenticated);
      };
      // Redirect hops never fire `load`; it fires once the frame reaches the final landing (or an error) page.
      frame.addEventListener('load', () => {
        try {
          const location = frame.contentWindow?.location;
          finish(location?.pathname === apiPath(OD_SILENT_SIGNIN_COMPLETE_PATH) && !new URLSearchParams(location.search).has('od_sso'));
        } catch {
          finish(false);
        }
      }, { once: true });
      timer = window.setTimeout(() => finish(false), timeoutMs);
      frame.src = url;
      document.body.appendChild(frame);
    });
  },
};

/**
 * Merged host only: when the hidden sync does not sign the visitor in, the page navigates once to the sign-in hand-off
 * from the application host. It carries the visitor's application-host session (and local drafts) over to the merged
 * host without asking for credentials; only when the application host has no session either does it end in the
 * normal sign-in. A per-tab record limits this to one navigation per {@link OD_SILENT_SIGNIN_PAGE_FALLBACK_WINDOW_MS},
 * so a miss leaves the visitor on the page. Single-prefix passthrough uses one attempt per tab and
 * coordinates tabs during the round trip because the host-only state cookie is shared.
 */
export const OD_SILENT_SIGNIN_PAGE_FALLBACK_KEY = 'od.silentSignInPageFallback.v1' as const;
export const OD_SILENT_SIGNIN_PAGE_FALLBACK_WINDOW_MS = 10 * 60 * 1000;
/** Internal path of the hand-off start route; the page reaches it under the merged host's sign-in prefix. */
const OD_LEGACY_HANDOFF_START_PATH = '/auth/legacy-handoff/start' as const;

export const odSilentSignInPage = {
  navigate(url: string): void {
    window.location.assign(url);
  },
};

/** Starts the page fallback when allowed; true when the page is navigating away. */
async function startSilentSignInPageFallback(): Promise<void> {
  const base = readPublicBase();
  if (!base || base.pagePrefix !== base.authPrefix) {
    navigateToHandoff(false);
    return;
  }
  if (navigator.onLine === false) return;
  const key = OD_SILENT_SIGNIN_PAGE_FALLBACK_KEY + '.inFlight';
  const start = () => {
    if (isOdSilentSignInOptedOut() || Number(readStorage(key)) > Date.now()) return;
    // Match the server's state lifetime. A closed tab cannot permanently block another tab.
    if (navigateToHandoff(true)) writeStorage(key, String(Date.now() + 120_000));
  };
  if (!navigator.locks) return start();
  // fail-open: If browser policy blocks locking, stay on the guest page instead of racing another tab.
  await navigator.locks.request(key, start).catch(() => {});
}

function navigateToHandoff(passthrough: boolean): boolean {
  const base = readPublicBase();
  const storage = safeSessionStorage();
  if (!base || !storage) return false;
  try {
    const last = Number(storage.getItem(OD_SILENT_SIGNIN_PAGE_FALLBACK_KEY));
    if (last > 0 && (passthrough || Date.now() - last < OD_SILENT_SIGNIN_PAGE_FALLBACK_WINDOW_MS)) return false;
    storage.setItem(OD_SILENT_SIGNIN_PAGE_FALLBACK_KEY, String(Date.now()));
  } catch {
    // fail-open: without a per-tab record the fallback could repeat, so it does not run at all.
    return false;
  }
  // The hand-off returns to this public page path; its URL fragment is reserved for the carried drafts.
  const returnTo = window.location.pathname + window.location.search;
  // Only this tab accepts the drafts the hand-off brings back (`applyDraftCarry` consumes the marker).
  expectDraftCarry(storage);
  odSilentSignInPage.navigate(apiPath(`${OD_LEGACY_HANDOFF_START_PATH}?${new URLSearchParams({ returnTo })}`, base));
  return true;
}

/**
 * Called when the account summary reports a signed-out visitor. On the first resolution of an eligible page
 * load it starts the background sync and returns a promise that settles when the caller should read the
 * account again. Returns null when Studio should publish the signed-out state right away.
 */
export function startOdSilentSignInIfEligible(): Promise<boolean> | null {
  if (inflight) return inflight;
  if (initialResolutionHandled) return null;
  initialResolutionHandled = true;
  if (!isEligibleEnvironment() || isOdSilentSignInOptedOut() || (isEmbeddedAuthEnabled() && isEntitlementModalOpen())) return null;
  inflight = odSilentSignInFrame.run(silentSignInFrameUrl(), OD_SILENT_SIGNIN_TIMEOUT_MS).then(async authenticated => {
    // Recheck: another tab may have signed out while the frame ran.
    if (!authenticated && !isOdSilentSignInOptedOut()) await startSilentSignInPageFallback();
    return authenticated;
  }).finally(() => {
    inflight = null;
    notify();
  });
  notify();
  return inflight;
}

/** Records the first account resolution of this page so later 401s (expired sessions) never start a sync. */
export function markOdSilentSignInResolved(): void {
  initialResolutionHandled = true;
}

/** A signed-in summary re-enables the sync for the next time this browser is signed out of Studio. */
export function resetOdSilentSignInAfterSignIn(pending?: ReturnType<typeof pendingGameLogout>, userId?: string): void {
  if (typeof window === 'undefined') return;
  if (pending?.userId && userId && pending.userId !== userId) finishLaneLogout(pending.raw);
  if (motionLaneEnabled() && readStorage(LOGOUT_PENDING) !== null) return;
  writeStorage(OD_SILENT_SIGNIN_OPT_OUT_KEY, null);
}

const LOGOUT_PENDING = 'ogsd.logoutPending.v1';

/** A failed or superseded logout must not re-enable automatic sign-in. */
export function beginLaneLogout(userId?: string): string | null {
  if (!motionLaneEnabled()) return null;
  const pending = JSON.stringify({ revision: crypto.randomUUID(), startedAt: Date.now(), from: 'game', userId });
  optOutOfOdSilentSignIn();
  writeStorage(LOGOUT_PENDING, pending);
  return pending;
}

// Snapshot before the account request. Its result must not settle a later logout or a Motion logout.
export function pendingGameLogout(): { raw: string; userId?: string } | null {
  if (!motionLaneEnabled()) return null;
  const raw = readStorage(LOGOUT_PENDING);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (value?.from !== 'game' || typeof value.revision !== 'string') return null;
    return { raw, userId: typeof value.userId === 'string' ? value.userId : undefined };
  } catch {
    // fail-open: Leave malformed markers in storage to keep automatic sign-in disabled.
    return null;
  }
}

export function finishLaneLogout(pending: string | null): void {
  if (pending && readStorage(LOGOUT_PENDING) === pending) writeStorage(LOGOUT_PENDING, null);
}

/** Sign-out must not immediately sign the user back in. */
export function optOutOfOdSilentSignIn(): void {
  if (typeof window === 'undefined') return;
  writeStorage(OD_SILENT_SIGNIN_OPT_OUT_KEY, '1');
}

export function isOdSilentSignInPending(): boolean {
  return inflight !== null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useOdSilentSignInPending(): boolean {
  return useSyncExternalStore(subscribe, isOdSilentSignInPending, () => false);
}

/** Test hook: restore module state between isolated tests. */
export function resetOdSilentSignInForTest(): void {
  initialResolutionHandled = false;
  inflight = null;
  listeners.clear();
}
