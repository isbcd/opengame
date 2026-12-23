import { readPublicBase } from '../../../shared/public-base';
import type { CloudSummaryApiResponse } from './cloudAccountTypes';

type Identity = CloudSummaryApiResponse & { activeWorkspaceId?: string };
export type SessionResult = { account: Identity | null | undefined; changed: boolean };
type View = { revision: number; masked: boolean; guest: boolean };
const listeners = new Set<() => void>();
let view: View = { revision: 0, masked: false, guest: false };
let check: ((explicit: boolean, denied: boolean) => void) | undefined;

export const privateSessionEnabled = () => Boolean(check);
export const readPrivateView = () => view;
export function subscribePrivateView(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function verifyPrivateSession(explicit = false) {
  check?.(explicit, false);
}

export function capturePrivateView() {
  const { revision } = view;
  return () => revision === view.revision && !view.masked && !view.guest;
}

function publish(revision: number, masked: boolean, guest = view.guest) {
  if (view.revision === revision && view.masked === masked && view.guest === guest) return;
  view = { revision, masked, guest };
  for (const listener of listeners) listener();
}

const signedOut = 'guest';
const retryDelays = [800, 2400, 6000];

// During rolling upgrades only a successful identity read can supply a missing response header.
// Never assign an owner to unlabelled project data from a storage event or a page hint.
async function identityOwner(response: Response, account: Identity): Promise<string | undefined> {
  const user = account.user?.id;
  const workspace = account.activeWorkspaceId ?? account.activeWorkspace?.id;
  if (!user || !workspace || account.authenticated !== true || account.state === 'signed-out') return;
  const label = response.headers.get('X-Studio-Owner');
  if (label) return label;
  const pair = JSON.stringify([user, workspace]);
  if (!crypto.subtle) return pair;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pair));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

/** Install above public-base routing so callers keep using internal, same-origin Studio paths. */
export function installPrivateSession(onResult: (result: SessionResult) => void) {
  const base = readPublicBase();
  if (!base) return () => {};
  const original = window.fetch;
  let owner: string | undefined;
  let signal = 0;
  let sequence = 0;
  let confirmed = 0;
  let pending: AbortController | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let lastProbe = -Infinity;

  function settle(next: string, order: number, account?: Identity | null) {
    if (order < confirmed && owner !== next) throw new DOMException('Stale response', 'AbortError');
    const leaving = owner !== undefined && owner !== signedOut && owner !== next;
    const changed = owner !== undefined && owner !== next;
    owner = next;
    if (changed || account !== undefined) confirmed = Math.max(confirmed, order);
    if (account !== undefined) {
      clearTimeout(retry);
      retry = undefined;
      onResult({ account, changed });
    } else if (changed) {
      // A private response can precede both identity endpoints. Drop the old caches immediately.
      onResult({ account: undefined, changed });
      verifyPrivateSession();
    }
    publish(view.revision + Number(leaving), view.masked && account === undefined && !changed, next === signedOut);
  }

  async function probe(attempt: number, generation: number) {
    lastProbe = performance.now();
    const order = ++sequence;
    const controller = pending = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await original.call(window, '/auth/me', { cache: 'no-store', signal: controller.signal });
      const data = await response.json();
      const guest = response.status === 401 && data?.errorCode === 'auth_required';
      const next = guest ? signedOut : response.ok && data ? await identityOwner(response, data) : undefined;
      if (generation !== signal || order < confirmed) return;
      if (controller.signal.aborted) throw new DOMException('Timeout', 'TimeoutError');
      if (next) {
        settle(next, order, guest ? null : data);
        return;
      }
    } catch { /* Network errors and invalid responses do not change ownership. */ }
    finally {
      clearTimeout(timeout);
      if (pending === controller) pending = undefined;
    }
    if (generation === signal && order >= confirmed && view.masked && attempt < retryDelays.length) {
      retry = setTimeout(() => void probe(attempt + 1, generation), retryDelays[attempt]);
    }
  }

  check = (explicit, denied) => {
    if (denied && (pending || retry || performance.now() - lastProbe < 800)) return;
    if (explicit) publish(view.revision, true);
    clearTimeout(retry);
    retry = undefined;
    pending?.abort();
    void probe(0, ++signal);
  };

  const wrapped: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    const path = url.pathname.startsWith(base.apiPrefix + '/') ? url.pathname.slice(base.apiPrefix.length) : url.pathname;
    if (url.origin !== location.origin || !/^\/(?:motion-api|cloud-api|api)\//.test(path)) {
      return original.call(window, input, init);
    }
    const order = ++sequence;
    const revision = view.revision;
    const generation = signal;
    const response = await original.call(window, input, init);
    const summary = path === '/motion-api/account/summary';
    const stale = () => revision !== view.revision || (summary && generation !== signal);
    if (stale()) throw new DOMException('Stale account request', 'AbortError');
    if (response.status === 401) check?.(false, true);
    if (!response.ok || response.redirected) return response;
    if (summary) {
      const data = await response.clone().json().catch(() => null);
      const guest = data?.authenticated === false && !data.user && data.state !== 'signed-in';
      const next = guest ? signedOut : data && await identityOwner(response, data);
      if (stale() || !next) throw new DOMException('Unverified summary', 'AbortError');
      settle(next, order, guest ? null : data);
    } else {
      const label = response.headers.get('X-Studio-Owner');
      if (label && label !== owner) {
        if (generation !== signal) throw new DOMException('Superseded request', 'AbortError');
        settle(label, order);
        if (stale()) throw new DOMException('Workspace changed', 'AbortError');
      }
    }
    return response;
  };
  window.fetch = wrapped;
  const onReturn = () => {
    if (!document.hidden && (!pending || performance.now() - lastProbe > 250)) verifyPrivateSession();
  };
  window.addEventListener('focus', onReturn);
  window.addEventListener('online', onReturn);
  document.addEventListener('visibilitychange', onReturn);
  return () => {
    signal++;
    pending?.abort();
    clearTimeout(retry);
    window.removeEventListener('focus', onReturn);
    window.removeEventListener('online', onReturn);
    document.removeEventListener('visibilitychange', onReturn);
    if (window.fetch === wrapped) window.fetch = original;
    check = undefined;
    publish(0, false, false);
  };
}
