import { expect, it } from 'vitest';
import { SIGN_IN_FREE_MODEL_CONFIG, SIGN_IN_HAPPYWAN_VIDEOS, SIGN_IN_NANO_IMAGES, hasLiveSignInPerk, isLiveSignInFreeLabel } from './signInPerks';

it('keeps the perk list and its counts in one config', () => {
  expect(SIGN_IN_FREE_MODEL_CONFIG.filter(perk => perk.status === 'live').map(perk => perk.name))
    .toEqual(['Nano Banana 3 Lite', 'GPT Image 2.6 Flare', 'Seedream 5.0 Flash', 'HappyWan Lite']);
  expect([SIGN_IN_NANO_IMAGES, SIGN_IN_HAPPYWAN_VIDEOS]).toEqual([100, 10]);
  expect(isLiveSignInFreeLabel('Nano Banana 3 Lite', 'image')).toBe(true);
  expect(isLiveSignInFreeLabel('Nano Banana 3', 'image')).toBe(false);
  expect(isLiveSignInFreeLabel('HappyWan Lite', 'video')).toBe(true);
  expect(hasLiveSignInPerk('both')).toBe(true);
});
