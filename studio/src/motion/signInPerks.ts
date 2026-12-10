/**
 * Free-after-sign-in models shown where no model catalog is loaded (header, Explore). Keep in step with
 * `isFreeAfterSignInImageModel`. Nano Banana 3 Lite, HappyWan Lite and any sign-up credit are not listed: the client
 * maps those models to Plus and has no credit amount, so they wait for the account service to confirm them.
 */
export const SIGN_IN_FREE_MODELS: readonly string[] = ['GPT Image 2.6 Flare', 'Seedream 5.0 Flash'];
