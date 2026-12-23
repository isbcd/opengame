import { apiUrl } from '../../../shared/api-paths';
import { readPublicBase } from '../../../shared/public-base';
import type { CloudSummaryApiResponse } from './cloudAccountTypes';

export type Identity = CloudSummaryApiResponse & { activeWorkspaceId?: string };
type View = { owner?: string | null; revision: number; masked: boolean; guest: boolean };
// A summary is verified from a clone before the gateway decodes the original response.
// Preserve that exact confirmation across the second asynchronous read.
const summaryChanges = new WeakMap<object, number>();
export function bindSummaryChange(response: Response, data: unknown) {
  const change = summaryChanges.get(response);
  if (change !== undefined && data && typeof data === 'object') summaryChanges.set(data, change);
}
export const summaryChange = (data: Identity | null) => data ? summaryChanges.get(data) : undefined;

const listeners = new Set<() => void>();
let view: View = { revision: 0, masked: false, guest: false };
let check: ((explicit: boolean) => void) | undefined;

export const privateSessionEnabled = () => Boolean(check);
export const readPrivateView = () => view;
export function isCurrentPrivateView(start: View) {
  return !view.guest && start.revision === view.revision && (start.owner === undefined || start.owner === view.owner);
}
export function subscribePrivateView(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function verifyPrivateSession(explicit = false) {
  check?.(explicit);
}

function publish(next: View) {
  if (view.owner === next.owner && view.revision === next.revision && view.masked === next.masked && view.guest === next.guest) return;
  view = next;
  for (const listener of listeners) listener();
}

const retryDelays = [800, 2400, 6000];
const cancelled = () => new DOMException('Stale account request', 'AbortError');

// During a rolling upgrade only an authenticated identity response can supply a missing header.
async function identityOwner(response: Response, account: Identity) {
  const user = account?.user?.id;
  const workspace = account?.activeWorkspaceId ?? account?.activeWorkspace?.id;
  if (!user || !workspace || account.authenticated !== true || account.state && account.state !== 'signed-in') return;
  const label = response.headers.get('X-Studio-Owner');
  if (label) return label;
  const pair = JSON.stringify([user, workspace]);
  if (!crypto.subtle) return pair;
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pair));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

/** Keep public-base routing underneath this guard so internal Studio URLs work unchanged. */
export function installPrivateSession(onIdentity: (account: Identity | null, changed: boolean) => number | void) {
  const base = readPublicBase();
  if (!base) return () => {};
  const original = window.fetch;
  let userId: string | undefined;
  let generation = 0;
  let sequence = 0;
  let confirmed = 0;
  let controller: AbortController | undefined;
  let pending: Promise<{ owner: string | null; change: number | void } | undefined> | undefined;
  let returnCheck: { from: number; to: number } | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let lastProbe = -Infinity;

  async function confirm(response: Response, data: Identity, order: number, notice: number, guest: boolean, refresh = false) {
    const next = guest ? null : await identityOwner(response, data);
    if (next === undefined || order < confirmed && next !== view.owner) throw cancelled();
    if (notice !== generation) {
      // Only a tab return may bridge a pending refresh. Reuse its exact confirmation
      // without publishing the older summary or accepting an intervening notice.
      const focus = returnCheck;
      if (!refresh || !next || focus?.from !== notice || focus.to !== generation) throw cancelled();
      const result = await pending;
      if (focus.to !== generation || result?.owner !== next || view.owner !== next) throw cancelled();
      return result;
    }
    const changed = view.owner !== undefined && view.owner !== next;
    // A workspace switch still rebinds SWR, but must not reset the same user's open project.
    const leaving = changed && (!userId || guest || data.user?.id !== userId);
    userId = guest ? undefined : data.user?.id;
    confirmed = Math.max(order, confirmed);
    clearTimeout(retry);
    publish({ owner: next, revision: view.revision + Number(leaving), masked: false, guest });
    return { owner: next, change: onIdentity(guest ? null : data, changed) };
  }

  async function probe(attempt: number, notice: number) {
    lastProbe = performance.now();
    const order = ++sequence;
    const current = controller = new AbortController();
    const timeout = setTimeout(() => current.abort(), 4000);
    try {
      const response = await original.call(window, '/auth/me', { cache: 'no-store', redirect: 'error', signal: current.signal });
      const data = await response.json();
      const guest = response.status === 401 && data?.errorCode === 'auth_required';
      if (!current.signal.aborted && (guest || response.ok)) return await confirm(response, data, order, notice, guest);
    } catch {
      if (notice !== generation) return;
    } finally {
      clearTimeout(timeout);
      if (controller === current) controller = undefined;
    }
    if (notice === generation && view.masked && !document.hidden) {
      retry = setTimeout(() => {
        if (notice === generation && view.masked && !document.hidden) pending = probe(attempt + 1, notice);
      }, retryDelays[attempt] ?? 15000);
    }
  }

  check = explicit => {
    if (explicit) publish({ ...view, masked: true });
    clearTimeout(retry);
    controller?.abort();
    generation++;
    if (!view.masked || !document.hidden) pending = probe(0, generation);
  };

  const guarded = async (input: RequestInfo | URL, init?: RequestInit, retryRead = true): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    const path = url.pathname.startsWith(base.apiPrefix + '/') ? url.pathname.slice(base.apiPrefix.length) : url.pathname;
    if (url.origin !== location.origin || !/^\/(?:motion-api|cloud-api|api)\//.test(path)) return original.call(window, input, init);
    const order = ++sequence, notice = generation, revision = view.revision;
    const response = await original.call(window, input, init);
    if (response.status === 401 && notice === generation && !controller && !view.masked && performance.now() - lastProbe > 800) check?.(false);
    if (!response.ok || response.redirected) return response;
    if (path === apiUrl('account/summary')) {
      const data = await response.clone().json();
      const guest = data?.authenticated === false && !data.user && (!data.state || data.state === 'signed-out');
      const { change } = await confirm(response, data, order, notice, guest, url.searchParams.get('refresh') === 'true');
      if (typeof change === 'number') summaryChanges.set(response, change);
      return response;
    }
    const label = response.headers.get('X-Studio-Owner');
    if (!label) return response;
    // A sibling can refresh the shared cache while identity verification is in flight.
    // Compare with the verified result before discarding a matching list response.
    while (view.masked || controller && (notice !== generation || label !== view.owner)) {
      if (view.masked) {
        await new Promise<void>(resolve => {
          const unsubscribe = subscribePrivateView(() => { unsubscribe(); resolve(); });
        });
      } else await pending;
    }
    if (view.owner === undefined) publish({ ...view, owner: label });
    // A response may cross the current verification, never an entire A → B → A cycle.
    if (label === view.owner && view.revision <= revision + 1) return response;
    if (retryRead && notice === generation && order > confirmed) {
      verifyPrivateSession();
      await pending;
    }
    if (revision !== view.revision) throw cancelled();
    // First binding need not invalidate a mounted list. Repeat a read once, never a write.
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (retryRead && view.owner && method.toUpperCase() === 'GET') return guarded(input, init, false);
    throw cancelled();
  };
  window.fetch = guarded;
  const onReturn = (event: Event) => {
    if (document.hidden) clearTimeout(retry);
    else if (event.type !== 'focus' || performance.now() - lastProbe > 250) {
      const from = generation;
      verifyPrivateSession();
      if (!view.masked && event.type !== 'online') returnCheck = { from, to: generation };
    }
  };
  window.addEventListener('focus', onReturn);
  window.addEventListener('online', onReturn);
  document.addEventListener('visibilitychange', onReturn);
  return () => {
    generation++;
    controller?.abort();
    clearTimeout(retry);
    window.removeEventListener('focus', onReturn);
    window.removeEventListener('online', onReturn);
    document.removeEventListener('visibilitychange', onReturn);
    if (window.fetch === guarded) window.fetch = original;
    check = undefined;
    publish({ revision: 0, masked: false, guest: false });
  };
}
