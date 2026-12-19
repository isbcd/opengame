import { readPublicBase } from '../../../shared/public-base';
import { safeLocalStorage } from '../utils/safeStorage';

/**
 * Same-origin session notices on the merged host. The OpenDesign site (`/cloud`) and Studio (`/studio`) share one
 * origin there, so a sign-out, sign-in or account switch on either side is announced on a BroadcastChannel and every
 * other page re-reads its own session. Messages never carry tokens or account details; the server revokes the linked
 * sessions itself. Nothing is sent or received without the merged host's public base element.
 */
export const OD_SESSION_CHANNEL_NAME = 'od:session' as const;
const OD_SESSION_CHANGED_TYPE = 'od-session-changed' as const;

export type OdSessionChangeReason = 'logout' | 'login' | 'switch';

export interface OdSessionChangedMessage {
  readonly type: typeof OD_SESSION_CHANGED_TYPE;
  readonly source: 'studio' | 'cloud';
  readonly reason: OdSessionChangeReason;
}

type PlatformSessionEvent = 'signing_out' | 'signed_out' | 'changed';

/** The original cloud host shares this channel with the platform logout page. */
export function subscribePlatformSession(onEvent: (type: PlatformSessionEvent) => void): () => void {
  if (readPublicBase() || typeof window === 'undefined' || typeof BroadcastChannel !== 'function') return () => {};
  try {
    const channel = new BroadcastChannel('od-auth-session');
    channel.onmessage = ({ data }) => {
      const type = typeof data === 'string' ? data : data?.type;
      if (type === 'signing_out' || type === 'signed_out' || type === 'changed') onEvent(type);
    };
    return () => channel.close();
  } catch {
    // fail-open: the next focus refresh still checks the session.
    return () => {};
  }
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

/** Test hook: close the channel between isolated tests. */
export function resetOdSessionChannelForTest(): void {
  channel?.close();
  channel = null;
}
