import type { GameCard } from '../../../shared/game-contract';
import { gameApi } from '../motion/game/gameCatalogRuntime';
import { getCachedCloudDisklessMode } from '../utils/cloudRuntime';

// Keep lookup provenance on the card across feed copies, outside its serialized payload.
const playDetails = Symbol('playDetails');

export function hasPlayDetails(card: GameCard) {
  return playDetails in card;
}

export async function lookupGameForPlay(id: string, pin?: string) {
  const detailed = Boolean(pin) || getCachedCloudDisklessMode();
  const card = await gameApi.lookup(id, pin, true);
  return detailed && card ? { ...card, [playDetails]: true } : card;
}
