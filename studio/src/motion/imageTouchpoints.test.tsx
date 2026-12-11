import { expect, it } from 'vitest';
import { SIGN_IN_FREE_MODEL_CONFIG, SIGN_IN_HAPPYWAN_VIDEOS, SIGN_IN_NANO_IMAGES, hasLiveSignInPerk, signInPerkFocus } from './signInPerks';

it('keeps the perk list and its counts in one config', () => {
  expect(SIGN_IN_FREE_MODEL_CONFIG.filter(perk => perk.status === 'live').map(perk => perk.name))
    .toEqual(['Nano Banana 3 Lite', 'GPT Image 2.6 Flare', 'Seedream 5.0 Flash', 'HappyWan Lite']);
  expect([SIGN_IN_NANO_IMAGES, SIGN_IN_HAPPYWAN_VIDEOS]).toEqual([100, 10]);
  expect(hasLiveSignInPerk('both')).toBe(true);
});

it('names the perk of the chosen model family: Nano images, HappyWan videos, or both', () => {
  expect(signInPerkFocus('Nano Banana 3 Lite')).toBe('image');
  expect(signInPerkFocus(undefined, 'nano-banana-pro')).toBe('image');
  expect(signInPerkFocus('HappyWan Lite', 'happywan-lite')).toBe('video');
  expect(signInPerkFocus('GPT Image 2.6 Flare', 'gpt-image-2.6-flare')).toBe('both');
  expect(signInPerkFocus('Seedance 2.5')).toBe('both');
  expect(signInPerkFocus()).toBe('both');
});
