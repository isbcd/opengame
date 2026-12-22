import { useEffect, useRef } from 'react';
import { getV2VisitId } from '../motion/trackingV2';
import type { DesignDeckEntry } from './DesignModuleDeck';

type DraftSource = {
  scope: string;
  homeVisit: number;
  deck: DesignDeckEntry | null;
  restoreMotion?: () => void;
};

export function useFirstSendAttribution(active: boolean, mode: string | null, scope: string, homeVisit: number) {
  const designDeckEntry = useRef<DesignDeckEntry | null>(null);
  const restored = useRef<DraftSource | null>(null);
  useEffect(() => {
    designDeckEntry.current = null;
  }, [active, mode, scope, homeVisit]);

  // A send temporarily clears the mode. Apply the source once, after the restored
  // draft commits and both studios' mode-change effects have cleared the old refs.
  useEffect(() => {
    const source = restored.current;
    restored.current = null;
    if (!source || !active || source.scope !== scope || source.homeVisit !== homeVisit) return;
    if (mode === 'design' && source.deck?.visit === getV2VisitId() && !designDeckEntry.current) {
      designDeckEntry.current = source.deck;
    }
    if (mode === 'motion') source.restoreMotion?.();
  });

  function restoreSource(deck: DesignDeckEntry | null, restoreMotion?: () => void) {
    if (deck || restoreMotion) restored.current = { scope, homeVisit, deck, restoreMotion };
  }
  return { designDeckEntry, restoreSource };
}
