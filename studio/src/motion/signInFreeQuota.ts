/**
 * What a guest gets for signing in: either perk, not both. Same names and values as `signInPerks.ts` (#900), so every
 * touchpoint says the same thing. The account service decides what is actually granted; the client only states it.
 */
/** Free Nano images after sign-in (the image half of the either-or perk). */
export const SIGN_IN_NANO_IMAGES = 100;
/** Free HappyWan videos after sign-in (the video half of the either-or perk). */
export const SIGN_IN_HAPPYWAN_VIDEOS = 10;

/** Copy params for `Sign in to generate {videos} HappyWan videos free` / `Sign in to generate {images} Nano images free`. */
export const signInFreeQuotaParams = () => ({
  videos: String(SIGN_IN_HAPPYWAN_VIDEOS),
  images: String(SIGN_IN_NANO_IMAGES),
});
