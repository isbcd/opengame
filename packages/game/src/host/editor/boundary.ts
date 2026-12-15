import { useSyncExternalStore } from 'react';
import { loadCommunityBriefs } from '../chrome/briefs.ts';
import { getGameHost } from '../binding.ts';

export const embeddedEditors = false;
export function usePublishMarket() {
  const { config } = getGameHost();
  return useSyncExternalStore(config.subscribe, config.market) ?? 'global';
}

export async function prepareCommunityRemix() {
  const host = getGameHost();
  const generation = host.storage.generation();
  await loadCommunityBriefs(host);
  host.signal.throwIfAborted();
  if (host.storage.generation() !== generation) throw new DOMException('Account changed', 'AbortError');
}
