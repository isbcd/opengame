import type { GameHost } from '../types.ts';

// Configuration is optional. Never delay the first render or carry a response
// across an account switch, including when the body is still being decoded.
export function createRuntimeConfig(api: GameHost['api'], account: GameHost['account'], signal: AbortSignal) {
  const listeners = new Set<() => void>();
  let market: 'cn' | 'global' | undefined;
  let revision = 0;
  const config: GameHost['config'] = {
    market: () => market,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  async function refresh() {
    const current = ++revision;
    market = undefined;
    config.previewOrigin = undefined;
    listeners.forEach(listener => listener());
    try {
      const response = await api.request(api.url('game', '/games/runtime-config'), {
        redirect: 'error', cache: 'no-store', signal,
      });
      if (!response.ok) return;
      const data = await response.json();
      if (signal.aborted || revision !== current) return;
      if (typeof data?.previewOrigin === 'string') config.previewOrigin = data.previewOrigin;
      if (data?.publishMarket === 'cn' || data?.publishMarket === 'global') market = data.publishMarket;
      listeners.forEach(listener => listener());
    } catch {
      // fail-open: The locale remains usable and no isolated origin is authorized.
    }
  }
  const off = account.subscribe(refresh);
  signal.addEventListener('abort', off, { once: true });
  void refresh();
  return config;
}
