import { getGameHost } from '../binding.ts';
import { apiRelativePath, serviceFor } from './paths.ts';

export function gameFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return getGameHost().api.request(input, init);
}

// Multi-request exports capture one transport for the entire revision.
const transports = new WeakMap<object, typeof fetch>();
export function getGameFetch(): typeof fetch {
  const { api } = getGameHost();
  let transport = transports.get(api);
  if (!transport) {
    const owner = new AbortController();
    onGameApiDispose(() => {
      transports.delete(api);
      owner.abort();
    });
    transport = async (input, init) => {
      owner.signal.throwIfAborted();
      return api.request(input, init);
    };
    transports.set(api, transport);
  }
  return transport;
}

export function gameResourceUrl(url: string): string {
  if (!url || !url.startsWith('/')) return url;
  const relative = apiRelativePath(url);
  if (!relative) return url;
  const target = getGameHost().api.url(serviceFor(relative), relative);
  return target.pathname + target.search + target.hash;
}

export function createGameEventSource(url: string): EventSource {
  return new EventSource(getGameHost().api.url('agent', url));
}

export function onGameApiDispose(cleanup: () => void, mountOnly = false): () => void {
  const { account, signal } = getGameHost();
  let active = true;
  const unsubscribe = mountOnly ? undefined : account.subscribe(dispose);
  function off() {
    if (!active) return;
    active = false;
    unsubscribe?.();
    signal.removeEventListener('abort', dispose);
  }
  function dispose() {
    if (!active) return;
    off();
    cleanup();
  }
  signal.addEventListener('abort', dispose, { once: true });
  return off;
}

export function gamePageHideHandler(listener: () => void, release: () => void) {
  let installed = false;
  return () => {
    if (installed) return;
    const view = getGameHost().root.ownerDocument.defaultView;
    if (!view) return;
    view.addEventListener('pagehide', listener);
    installed = true;
    onGameApiDispose(() => {
      view.removeEventListener('pagehide', listener);
      installed = false;
      release();
    });
  };
}
