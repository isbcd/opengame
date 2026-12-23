// The cookie is shared. A tab waiting for its turn in Web Locks must stop
// mutations as soon as the first tab starts changing the session.
export const WORKSPACE_TRANSITION = 'om:workspace-transition';
let uncertain = false;
const listeners = new Set<() => void>();

export function subscribeWorkspaceTransition(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function workspaceUncertain() {
  return uncertain;
}

export function markWorkspaceUncertain(value: boolean) {
  if (value === uncertain) return;
  uncertain = value;
  for (const listener of listeners) listener();
}

export function currentWorkspaceTransition() {
  try { return localStorage.getItem(WORKSPACE_TRANSITION); } catch { return null; }
}

function blockMutation(method: string, input: string | URL) {
  if (/^(GET|HEAD|OPTIONS)$/i.test(method)) return false;
  const url = new URL(input, location.href);
  if (url.origin !== location.origin) return false;
  const path = url.pathname.replace(/^\/studio(?:\/_api\/(?:game|site))?\//, '/');
  if (!/^\/(?:motion-api|cloud-api|design-api|api)\//.test(path) ||
      path === '/motion-api/account/workspaces/sync') return false;
  return uncertain || Boolean(currentWorkspaceTransition());
}

// Never enqueue a write for replay under a different owner. Reject it through
// the caller's existing failed-request path. Authentication remains available.
export function installWorkspaceWriteGuard() {
  const original = window.fetch;
  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  const targets = new WeakMap<XMLHttpRequest, { method: string; url: string }>();
  const wrapped: typeof fetch = (input, init) => {
    const request = input instanceof Request ? input : null;
    if (blockMutation(init?.method ?? request?.method ?? 'GET', request?.url ?? String(input))) {
      return Promise.resolve(new Response(null, { status: 409 }));
    }
    return original.call(window, input, init);
  };
  window.fetch = wrapped;
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...args: unknown[]) {
    Reflect.apply(open, this, [method, url, ...args]);
    targets.set(this, { method, url: new URL(url, location.href).href });
  };
  XMLHttpRequest.prototype.send = function (body) {
    const target = targets.get(this);
    if (target && blockMutation(target.method, target.url)) throw new DOMException('', 'InvalidStateError');
    send.call(this, body);
  };
  return () => {
    if (window.fetch === wrapped) window.fetch = original;
    XMLHttpRequest.prototype.open = open;
    XMLHttpRequest.prototype.send = send;
  };
}
