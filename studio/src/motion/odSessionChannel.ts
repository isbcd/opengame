import { readPublicBase } from '../../../shared/public-base';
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
export const OD_AUTH_SESSION_CHANNEL_NAME = 'od-auth-session' as const;
const AMR_SIGNOUT_NAVIGATION_TIMEOUT_MS = 3_000;
const OD_SESSION_CHANGED_TYPE = 'od-session-changed' as const;
const MERGED_SESSION_CHANGE_COALESCE_MS = 1_000;

export type OdSessionChangeReason = 'logout' | 'login' | 'switch';

export interface OdSessionChangedMessage {
  readonly type: typeof OD_SESSION_CHANGED_TYPE;
  readonly source: 'studio' | 'cloud';
  readonly reason: OdSessionChangeReason;
}

/** Last signed-in account this browser announced, so a changed identity can be announced as a switch. */
const LAST_ACCOUNT_KEY = 'od.session.lastAccount.v1';
const REASONS: ReadonlySet<string> = new Set(['logout', 'login', 'switch']);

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
export function subscribeOdSessionChanges(onChange: (message: OdSessionChangedMessage) => void): () => void {
  const target = openChannel();
  if (!target) return () => {};
  const listener = (event: MessageEvent) => {
    if (!isOdSessionChangedMessage(event.data)) return;
    // A sign-out elsewhere ends this browser's account record too, so the next account is announced as a sign-in.
    if (event.data.reason === 'logout') safeLocalStorage()?.removeItem(LAST_ACCOUNT_KEY);
    onChange(event.data);
  };
  target.addEventListener('message', listener);
  return () => target.removeEventListener('message', listener);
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

export type AmrAuthSessionMessage =
  | { readonly type: 'signed_out'; readonly confirmedAtMs: number }
  | { readonly type: 'signing_out' }
  | 'changed';

export function isAmrAuthSessionMessage(value: unknown): value is AmrAuthSessionMessage {
  if (value === 'changed') return true;
  if (!value || typeof value !== 'object') return false;
  const message = value as Record<string, unknown>;
  const keys = Object.keys(message);
  if (message.type === 'signing_out') return keys.length === 1;
  return message.type === 'signed_out'
    && keys.length === 2
    && typeof message.confirmedAtMs === 'number'
    && Number.isFinite(message.confirmedAtMs);
}

/** Calls `onChange` for actionable AMR session notices from another same-origin page. */
export function subscribeAmrAuthSessionChanges(
  onChange: (message: Exclude<AmrAuthSessionMessage, { type: 'signing_out' }>) => void,
): () => void {
  if (!readAmrSignoutConfig() || typeof BroadcastChannel !== 'function') {
    return () => {};
  }
  let target: BroadcastChannel;
  try {
    target = new BroadcastChannel(OD_AUTH_SESSION_CHANNEL_NAME);
  } catch {
    return () => {};
  }
  const listener = (event: MessageEvent) => {
    if (!isAmrAuthSessionMessage(event.data)
      || (event.data !== 'changed' && event.data.type === 'signing_out')) {
      return;
    }
    if (amrSignoutInProgress) return;
    onChange(event.data);
  };
  target.addEventListener('message', listener);
  return () => {
    target.removeEventListener('message', listener);
    target.close();
  };
}

export function subscribeMergedSessionChanges(onChange: () => void): () => void {
  let coalesceTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleChange = () => {
    if (coalesceTimer !== undefined) return;
    coalesceTimer = setTimeout(() => {
      coalesceTimer = undefined;
      onChange();
    }, MERGED_SESSION_CHANGE_COALESCE_MS);
  };
  const unsubscribeOdSession = subscribeOdSessionChanges(scheduleChange);
  const unsubscribeAmrSession = subscribeAmrAuthSessionChanges(scheduleChange);
  return () => {
    unsubscribeOdSession();
    unsubscribeAmrSession();
    if (coalesceTimer !== undefined) clearTimeout(coalesceTimer);
  };
}

interface AmrSignoutNotificationState {
  notified: boolean;
  timedOut: boolean;
}

let amrSignoutInProgress = false;

function broadcastAmrAuthSession(message: AmrAuthSessionMessage, state?: AmrSignoutNotificationState): void {
  if (state?.notified) return;
  if (state) state.notified = true;
  if (!readAmrSignoutConfig()) return;
  if (typeof BroadcastChannel !== 'function') return;
  let target: BroadcastChannel | null = null;
  try {
    target = new BroadcastChannel(OD_AUTH_SESSION_CHANNEL_NAME);
    target.postMessage(message);
  } catch {
    // fail-open: local Studio logout must never depend on the notification channel.
  } finally {
    target?.close();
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
  amrSignoutInProgress = true;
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
    amrSignoutInProgress = false;
  }
}

/** Test hook: close the channel between isolated tests. */
export function resetOdSessionChannelForTest(): void {
  channel?.close();
  channel = null;
}
