import { readPublicBase } from '../../../shared/public-base';
import { dispatchPrivateAccountChanged, getPrivateStorageEpoch, getPrivateSwrIdentity, isCurrentPrivateStorageEpoch } from './swrCache';
import { safeLocalStorage } from '../utils/safeStorage';
import { postAmrSessionAction, resolveAmrSession } from '../api/amrSession';

interface MetaDocument {
  querySelector(selectors: string): { getAttribute(name: string): string | null } | null;
}

/**
 * Same-origin session notices on the merged host. The OpenDesign site (`/cloud`) and Studio (`/studio`) share one
 * origin there, so a sign-out, sign-in or account switch on either side is announced on a BroadcastChannel and every
 * other page re-reads its own session. Messages never carry tokens or account details; the server revokes the linked
 * sessions itself. Nothing is sent or received without the merged host's public base element.
 */
export const OD_SESSION_CHANNEL_NAME = 'od:session' as const;
const OD_AUTH_SESSION_CHANNEL_NAME = 'od-auth-session' as const;
const AMR_SIGNOUT_NAVIGATION_TIMEOUT_MS = 3_000;
const OD_SESSION_CHANGED_TYPE = 'od-session-changed' as const;

export type OdSessionChangeReason = 'logout' | 'login' | 'switch';

export interface OdSessionChangedMessage {
  readonly type: typeof OD_SESSION_CHANGED_TYPE;
  readonly source: 'studio' | 'cloud';
  readonly reason: OdSessionChangeReason;
}

/** Last signed-in account this browser announced, so a changed identity can be announced as a switch. */
const LAST_ACCOUNT_KEY = 'od.session.lastAccount.v1';
const REASONS: ReadonlySet<string> = new Set(['logout', 'login', 'switch']);

let authChannel: BroadcastChannel | null = null;
let channel: BroadcastChannel | null = null;

function openChannel(): BroadcastChannel | null {
  if (channel) return channel;
  if (!readPublicBase() || typeof BroadcastChannel !== 'function') return null;
  try {
    channel = new BroadcastChannel(OD_SESSION_CHANNEL_NAME);
  } catch {
    // fail-open: without a channel the pages re-read their session on the next focus or request as before.
    channel = null;
  }
  return channel;
}

export function isOdSessionChangedMessage(value: unknown): value is OdSessionChangedMessage {
  if (!value || typeof value !== 'object') return false;
  const message = value as Record<string, unknown>;
  return message.type === OD_SESSION_CHANGED_TYPE && (message.source === 'studio' || message.source === 'cloud')
    && typeof message.reason === 'string' && REASONS.has(message.reason);
}

/** Tells the other same-origin pages to re-read their session. */
export function announceOdSessionChange(reason: OdSessionChangeReason): void {
  const target = openChannel();
  if (!target) return;
  const message: OdSessionChangedMessage = { type: OD_SESSION_CHANGED_TYPE, source: 'studio', reason };
  try {
    target.postMessage(message);
  } catch {
    // fail-open: a closed channel only skips the notice.
  }
  if (reason === 'logout') safeLocalStorage()?.removeItem(LAST_ACCOUNT_KEY);
}

/**
 * Records the verified signed-in account of this page and announces a change of account in this browser: the first
 * account after a sign-out (or on a fresh browser) as a sign-in, a different account than the last one as a switch.
 */
export function noteOdSessionAccount(userId: string | undefined): void {
  const storage = readPublicBase() && userId ? safeLocalStorage() : null;
  if (!storage || !userId) return;
  let previous: string | null = null;
  try {
    previous = storage.getItem(LAST_ACCOUNT_KEY);
    if (previous === userId) return;
    storage.setItem(LAST_ACCOUNT_KEY, userId);
  } catch {
    // fail-open: without storage only the notice is skipped.
    return;
  }
  announceOdSessionChange(previous ? 'switch' : 'login');
}

/** Calls `onChange` for every session notice from another same-origin page; returns the unsubscribe function. */
export function subscribeOdSessionChanges(
  onChange: (message: OdSessionChangedMessage) => void,
  revalidate?: () => void,
): () => void {
  if (!readPublicBase() || typeof window === 'undefined') return () => {};
  const target = openChannel();
  const onRestore = (event: PageTransitionEvent) => {
    if (event.persisted) revalidate?.();
  };
  const onVisible = () => {
    if (!authChannel && document.visibilityState === 'visible') revalidate?.();
  };
  window.addEventListener('pageshow', onRestore);
  document.addEventListener('visibilitychange', onVisible);
  const listener = (event: MessageEvent) => {
    if (!isOdSessionChangedMessage(event.data)) return;
    // A sign-out elsewhere ends this browser's account record too, so the next account is announced as a sign-in.
    if (event.data.reason === 'logout') safeLocalStorage()?.removeItem(LAST_ACCOUNT_KEY);
    onChange(event.data);
  };
  target?.addEventListener('message', listener);
  const authListener = (event: MessageEvent) => {
    const data = event.data;
    const logout = data?.type === 'signed_out' && Number.isFinite(data.confirmedAtMs);
    if (!logout && data !== 'changed') return;
    onChange({ type: OD_SESSION_CHANGED_TYPE, source: 'cloud', reason: logout ? 'logout' : 'switch' });
  };
  try {
    authChannel ??= new BroadcastChannel(OD_AUTH_SESSION_CHANNEL_NAME);
    authChannel.addEventListener('message', authListener);
  } catch {
    // fail-open: keep the original channel and revalidate on visibility changes.
  }
  return () => {
    window.removeEventListener('pageshow', onRestore);
    document.removeEventListener('visibilitychange', onVisible);
    target?.removeEventListener('message', listener);
    authChannel?.removeEventListener('message', authListener);
  };
}

export function watchHostedSession(retire: () => void, reread: () => void): () => void {
  return subscribeOdSessionChanges(message => {
    // Studio peers publish their verified scope through storage. Never purge another tab's new scope.
    if (message.source === 'cloud' && getPrivateSwrIdentity() && isCurrentPrivateStorageEpoch(getPrivateStorageEpoch())) {
      retire();
    } else {
      reread();
    }
    dispatchPrivateAccountChanged(false, true);
  }, () => {
    if (!getPrivateSwrIdentity()) return;
    reread();
    dispatchPrivateAccountChanged(false, true);
  });
}

function readAmrSignoutConfig(doc?: MetaDocument): { origin: string } | null {
  const documentRef = doc ?? globalThis.document as MetaDocument | undefined;
  const base = readPublicBase(documentRef);
  if (!base || !documentRef) return null;
  const meta = documentRef.querySelector('meta[data-amr-signout-enabled="1"]');
  if (!meta) return null;
  const raw = meta.getAttribute('data-amr-signout-origin')?.trim();
  if (!raw) return null;
  try {
    const origin = new URL(raw);
    if (!['https:', 'http:'].includes(origin.protocol) || origin.origin !== raw) return null;
    return { origin: origin.origin };
  } catch {
    // fail-open: malformed runtime metadata must not interrupt local logout.
    return null;
  }
}

type AmrAuthSessionMessage = { type: 'signed_out'; confirmedAtMs: number } | 'changed';

interface AmrSignoutNotificationState {
  notified: boolean;
  timedOut: boolean;
}

function broadcastAmrAuthSession(message: AmrAuthSessionMessage, state?: AmrSignoutNotificationState): void {
  if (state?.notified) return;
  if (state) state.notified = true;
  if (!readAmrSignoutConfig()) return;
  if (typeof BroadcastChannel !== 'function') return;
  let target: BroadcastChannel | null = null;
  try {
    target = authChannel ?? new BroadcastChannel(OD_AUTH_SESSION_CHANNEL_NAME);
    target.postMessage(message);
  } catch {
    // fail-open: local Studio logout must never depend on the notification channel.
  } finally {
    if (target !== authChannel) target?.close();
  }
}

/** Ends the AMR browser session after local Studio logout, when enabled for a trusted merged-site page. */
async function signOutMergedSiteAmrSessionInternal(
  fetcher: typeof fetch,
  state?: AmrSignoutNotificationState,
): Promise<void> {
  const config = readAmrSignoutConfig();
  if (!config) return;
  const resolved = await resolveAmrSession(fetcher, config.origin);
  if (resolved.failed) {
    broadcastAmrAuthSession('changed', state);
    return;
  }
  if (!resolved.target) return;
  const target = resolved.target;
  let transientFailure = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await postAmrSessionAction(fetcher, config.origin, target);
      if (response.status >= 200 && response.status < 300) {
        broadcastAmrAuthSession({ type: 'signed_out', confirmedAtMs: Date.now() }, state);
        return;
      }
      if (response.status === 401 || response.status === 404) {
        broadcastAmrAuthSession({ type: 'signed_out', confirmedAtMs: Date.now() }, state);
        return;
      }
      if (response.status === 409) {
        await resolveAmrSession(fetcher, config.origin);
        broadcastAmrAuthSession('changed', state);
        return;
      }
      transientFailure = response.status >= 500;
      if (!transientFailure && !state?.timedOut) console.warn(`[auth] AMR sign-out rejected (${response.status})`);
    } catch (error) {
      transientFailure = true;
      if (attempt === 1 && !state?.timedOut) console.warn('[auth] AMR sign-out failed after retry', error);
    }
    if (!transientFailure) break;
  }
  if (transientFailure && !state?.timedOut) console.warn('[auth] AMR sign-out unavailable after retry');
  broadcastAmrAuthSession('changed', state);
}

export async function signOutMergedSiteAmrSession(fetcher: typeof fetch = fetch): Promise<void> {
  await signOutMergedSiteAmrSessionInternal(fetcher);
}

function isMergedSiteAmrSignoutEnabled(): boolean {
  return readAmrSignoutConfig() !== null;
}

/** Wait for the AMR sign-out briefly so page navigation does not abort the browser request. */
export async function signOutMergedSiteAmrSessionBeforeNavigation(
  fetcher: typeof fetch = fetch,
  timeoutMs = AMR_SIGNOUT_NAVIGATION_TIMEOUT_MS,
): Promise<void> {
  if (!isMergedSiteAmrSignoutEnabled()) return;
  const state: AmrSignoutNotificationState = { notified: false, timedOut: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      state.timedOut = true;
      console.warn('[auth] AMR sign-out timed out before navigation');
      broadcastAmrAuthSession('changed', state);
      resolve();
    }, timeoutMs);
  });
  try {
    await Promise.race([signOutMergedSiteAmrSessionInternal(fetcher, state), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Test hook: close the channel between isolated tests. */
export function resetOdSessionChannelForTest(): void {
  authChannel?.close();
  authChannel = null;
  channel?.close();
  channel = null;
}
