import { readPublicBase } from '../../../shared/public-base';
import { safeLocalStorage } from '../utils/safeStorage';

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
const AMR_SIGNOUT_TIMEOUT_MS = 5_000;
const AMR_RESOLVE_PATH = ['', 'api', 'auth', 'account', 'resolve'].join('/');
const AMR_SIGNOUT_PATH = ['', 'api', 'auth', 'sign-out'].join('/');
const AMR_REVOKE_PATH = ['', 'api', 'auth', 'account', 'revoke'].join('/');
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

interface AmrSessionTarget {
  readonly appUserId: string;
  readonly sessionId: string;
}

interface AmrSessionResponse {
  readonly current?: unknown;
  readonly appUserId?: unknown;
  readonly sessionId?: unknown;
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

function amrUrl(origin: string, path: string): string {
  return new URL(path, origin + '/').toString();
}

function broadcastAmrAuthSession(message: { type: 'signed_out'; confirmedAtMs: number } | 'changed'): void {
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

function parseAmrSession(raw: unknown): AmrSessionTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const payload = raw as AmrSessionResponse;
  const nested = payload.current && typeof payload.current === 'object' && !Array.isArray(payload.current)
    ? payload.current as AmrSessionResponse
    : payload;
  return typeof nested.appUserId === 'string' && nested.appUserId && typeof nested.sessionId === 'string' && nested.sessionId
    ? { appUserId: nested.appUserId, sessionId: nested.sessionId }
    : null;
}

async function fetchWithTimeout(fetcher: typeof fetch, input: string, init: RequestInit): Promise<Response> {
  const timeout = AbortSignal.timeout(AMR_SIGNOUT_TIMEOUT_MS);
  return fetcher(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
}

async function resolveAmrSession(fetcher: typeof fetch, origin: string): Promise<{ target: AmrSessionTarget | null; failed: boolean }> {
  try {
    const response = await fetchWithTimeout(fetcher, amrUrl(origin, AMR_RESOLVE_PATH), {
      method: 'GET', credentials: 'include', cache: 'no-store', headers: { Accept: 'application/json' },
    });
    if (response.status === 401 || response.status === 404) return { target: null, failed: false };
    if (!response.ok) throw new Error(`AMR account resolve failed (${response.status})`);
    return { target: parseAmrSession(await response.json().catch(() => {
      // fail-open: malformed account data is treated as no current session.
      return null;
    })), failed: false };
  } catch (error) {
    console.warn('[auth] Failed to resolve AMR session during merged-site logout', error);
    return { target: null, failed: true };
  }
}

async function postAmrSignout(fetcher: typeof fetch, origin: string, path: string, target: AmrSessionTarget): Promise<Response> {
  return fetchWithTimeout(fetcher, amrUrl(origin, path), {
    method: 'POST', credentials: 'include', cache: 'no-store', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedAppUserId: target.appUserId, expectedSessionId: target.sessionId }),
  });
}

/** Ends the AMR browser session after local Studio logout, when enabled for a trusted merged-site page. */
export async function signOutMergedSiteAmrSession(fetcher: typeof fetch = fetch): Promise<void> {
  const config = readAmrSignoutConfig();
  if (!config) return;
  const resolved = await resolveAmrSession(fetcher, config.origin);
  if (resolved.failed) {
    broadcastAmrAuthSession('changed');
    return;
  }
  if (!resolved.target) return;
  const target = resolved.target;
  let transientFailure = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await postAmrSignout(fetcher, config.origin, AMR_SIGNOUT_PATH, target);
      if (response.status >= 200 && response.status < 300) {
        broadcastAmrAuthSession({ type: 'signed_out', confirmedAtMs: Date.now() });
        return;
      }
      if (response.status === 401 || response.status === 404) {
        broadcastAmrAuthSession({ type: 'signed_out', confirmedAtMs: Date.now() });
        return;
      }
      if (response.status === 409) {
        await resolveAmrSession(fetcher, config.origin);
        broadcastAmrAuthSession('changed');
        return;
      }
      transientFailure = response.status >= 500;
      if (!transientFailure) console.warn(`[auth] AMR sign-out rejected (${response.status})`);
    } catch (error) {
      transientFailure = true;
      if (attempt === 1) console.warn('[auth] AMR sign-out failed after retry', error);
    }
    if (!transientFailure) break;
  }
  if (transientFailure) {
    console.warn('[auth] AMR sign-out unavailable, falling back to account revoke');
    void postAmrSignout(fetcher, config.origin, AMR_REVOKE_PATH, target).catch(error => {
      console.warn('[auth] AMR account revoke failed during merged-site logout', error);
    });
  }
  broadcastAmrAuthSession('changed');
}

/** Test hook: close the channel between isolated tests. */
export function resetOdSessionChannelForTest(): void {
  channel?.close();
  channel = null;
}
