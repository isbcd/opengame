import { useSyncExternalStore } from 'react';
import { getGameHost } from '../binding.ts';

export const embeddedEditors = false;
export function usePublishMarket(locale: string) {
  const { config } = getGameHost();
  const market = useSyncExternalStore(config.subscribe, config.market);
  return locale === 'zh-CN' ? 'cn' : market ?? 'global';
}

export async function prepareCommunityRemix() {
  const host = getGameHost();
  const { loadCommunityBriefs } = await import('../chrome/briefs.ts');
  host.signal.throwIfAborted();
  await loadCommunityBriefs(host);
}
