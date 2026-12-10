/**
 * What a guest gets for signing in, as shown on the HappyWan touchpoints: one of the two, not both. The numbers live here
 * so every touchpoint says the same thing. The account service decides what is actually granted; the client only states it.
 */
export const SIGN_IN_FREE_QUOTA = {
  /** Free HappyWan video generations after sign-in. */
  happyWanVideos: 10,
  /** Free Nano image generations after sign-in (instead of the videos). */
  nanoImages: 100,
} as const;

/** Copy params for `Sign in to generate {videos} HappyWan videos free` and the either-or line. */
export const signInFreeQuotaParams = () => ({
  videos: String(SIGN_IN_FREE_QUOTA.happyWanVideos),
  images: String(SIGN_IN_FREE_QUOTA.nanoImages),
});
