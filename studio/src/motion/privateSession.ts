import { apiUrl } from '../../../shared/api-paths';
import { readPublicBase } from '../../../shared/public-base';
import type { CloudSummaryApiResponse } from './cloudAccountTypes';

export type Identity = CloudSummaryApiResponse & { activeWorkspaceId?: string };
type View = { revision: number; masked: boolean; guest: boolean };
const listeners = new Set<() => void>();
let view: View = { revision: 0, masked: false, guest: false };
let check: ((explicit: boolean) => void) | undefined;

export const privateSessionEnabled = () => Boolean(check);
export const readPrivateView = () => view;
export function subscribePrivateView(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function verifyPrivateSession(explicit = false) {
  check?.(explicit);
}

function publish(next: View) {
  if (view.revision === next.revision && view.masked === next.masked && view.guest === next.guest) return;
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
export function installPrivateSession(onIdentity: (account: Identity | null, changed: boolean) => void) {
  const base = readPublicBase();
  if (!base) return () => {};
  const original = window.fetch;
  let owner: string | null | undefined;
  let generation = 0;
  let sequence = 0;
  let confirmed = 0;
  let controller: AbortController | undefined;
  let pending: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let lastProbe = -Infinity;

  async function confirm(response: Response, data: Identity, order: number, notice: number, guest: boolean) {
    const next = guest ? null : await identityOwner(response, data);
    if (next === undefined || notice !== generation || order < confirmed && next !== owner) throw cancelled();
    const changed = owner !== undefined && owner !== next;
    confirmed = Math.max(order, confirmed);
    owner = next;
    clearTimeout(retry);
    publish({ revision: view.revision + Number(changed), masked: false, guest });
    onIdentity(guest ? null : data, changed);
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
      if (!current.signal.aborted && (guest || response.ok)) await confirm(response, data, order, notice, guest);
    } catch {
      // A failed check is not a logout. Only covered, visible pages keep trying.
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
    if (revision !== view.revision) throw cancelled();
    if (response.status === 401 && notice === generation && !controller && !view.masked && performance.now() - lastProbe > 800) check?.(false);
    if (!response.ok || response.redirected) return response;
    if (path === apiUrl('account/summary')) {
      const data = await response.clone().json();
      await confirm(response, data, order, notice, data?.authenticated === false && !data.user && (!data.state || data.state === 'signed-out'));
      return response;
    }
    const label = response.headers.get('X-Studio-Owner');
    if (!label) return response;
    // A different label is a reason to verify, never permission to adopt the new account.
    if (owner !== undefined && label !== owner && notice === generation && !controller && !view.masked && retryRead) check?.(false);
    while (revision === view.revision && (view.masked || controller && notice !== generation)) {
      if (view.masked) {
        await new Promise<void>(resolve => {
          const unsubscribe = subscribePrivateView(() => { unsubscribe(); resolve(); });
        });
      } else await pending;
    }
    if (revision !== view.revision) throw cancelled();
    if (owner === undefined) owner = label;
    if (owner === label) return response;
    // First binding need not invalidate a mounted list. Repeat a read once, never a write.
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (retryRead && owner && method.toUpperCase() === 'GET') return guarded(input, init, false);
    throw cancelled();
  };
  window.fetch = guarded;
  const onReturn = (event: Event) => {
    if (document.hidden) clearTimeout(retry);
    else if (event.type !== 'focus' || performance.now() - lastProbe > 250) verifyPrivateSession();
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
