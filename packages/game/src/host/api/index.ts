import { shellFetch, type ShellSdk } from '@opendesignai/shell-sdk';
import { createWriteGuard } from './writes.ts';
import type { GameHost } from '../types.ts';
import { apiRelativePath, apiUrl, serviceFor } from './paths.ts';

type ApiOptions = Pick<GameHost, 'account' | 'signal'> & {
  sdk: Pick<ShellSdk, 'fetch'>;
  origin: string;
  openStream?: (url: URL) => EventSource;
};

export function createGameApi({ sdk, account, signal, origin, openStream = url => new EventSource(url) }: ApiOptions): GameHost['api'] {
  signal.throwIfAborted();
  const writes = createWriteGuard();
  const send = sdk.fetch ?? shellFetch;
  let generation = new AbortController();
  const off = account.subscribe(() => {
    const old = generation;
    generation = new AbortController();
    old.abort();
  });
  signal.addEventListener('abort', off, { once: true });

  function gateway(target: URL): URL {
    const relative = apiRelativePath(target.pathname);
    if (target.origin !== origin || !relative || target.username || target.password) {
      throw new Error('Expected a same-origin Game API URL');
    }
    target.pathname = apiUrl(relative);
    return target;
  }

  return {
    writes,
    url(service, path) {
      const target = new URL(apiUrl(path), origin);
      if (serviceFor(apiRelativePath(target.pathname)!) !== service) throw new Error('Wrong Game service');
      return target;
    },
    async request(input, init) {
      const request = input instanceof Request ? input : undefined;
      const raw = request?.url ?? String(input);
      if (raw.startsWith('/') && apiRelativePath(raw)) apiUrl(raw);
      const url = new URL(raw, origin);
      const caller = init?.signal ?? request?.signal;
      const scope = AbortSignal.any([signal, generation.signal, ...(caller ? [caller] : [])]);
      scope.throwIfAborted();
      const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
      let response: Response;
      if (url.origin === origin && apiRelativePath(url.pathname)) {
        const target = gateway(url);
        const guarded = !['GET', 'HEAD'].includes(method) &&
          /^\/(?:super-agent|assets)(?:\/|$)/.test(apiRelativePath(target.pathname)!);
        if (guarded && !account.owner()) throw new Error('Game account required');
        const mapped = request ? new Request(target, request) : target;
        const sent = send(mapped, { ...init, mode: 'same-origin', signal: scope });
        response = await (guarded ? writes.track(sent, scope) : sent);
      } else {
        // Sample media, signed assets and files within a package are reads only.
        const mode = init?.mode ?? request?.mode;
        if ((mode === 'same-origin' && url.origin !== origin)
          || !['GET', 'HEAD'].includes(method) || !['http:', 'https:', 'blob:', 'data:'].includes(url.protocol)
          || url.username || url.password || (url.origin === origin && /^\/(?:api|auth|.*-api)(?:\/|$)/.test(url.pathname))) {
          throw new Error('Unsupported Game resource');
        }
        response = await shellFetch(url, {
          method, signal: scope, credentials: 'omit', referrerPolicy: 'no-referrer',
          cache: init?.cache ?? request?.cache, mode, redirect: init?.redirect ?? request?.redirect,
        });
      }
      scope.throwIfAborted();
      return response;
    },
    events(url, onData, onFailure) {
      const scope = AbortSignal.any([signal, generation.signal]);
      scope.throwIfAborted();
      const source = openStream(gateway(new URL(url)));
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        scope.removeEventListener('abort', close);
        for (const name of names) source.removeEventListener(name, onData as EventListener);
        source.onerror = null;
        source.close();
      };
      const names = ['message', 'chat', 'chat-patch'];
      for (const name of names) source.addEventListener(name, onData as EventListener);
      source.onerror = onFailure;
      scope.addEventListener('abort', close, { once: true });
      return close;
    },
  };
}
