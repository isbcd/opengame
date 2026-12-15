import { useSyncExternalStore } from 'react';
import { getGameHost } from '../binding.ts';

export const embeddedEditors = false;
export function usePublishMarket() {
  const { config } = getGameHost();
  return useSyncExternalStore(config.subscribe, config.market) ?? 'global';
}
