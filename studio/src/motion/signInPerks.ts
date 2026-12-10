/**
 * What signing in unlocks, as one list. Only `live` entries are shown (header, Explore, the image page, the composer card,
 * the model picker badge and the guest generate button) and only they count as free in `openDesignImageModelTier`.
 * `pending` entries are perks other sites already advertise that the client cannot confirm yet: turn one on by setting its
 * status to 'live' once the account service grants it.
 */
export type SignInPerkStatus = 'live' | 'pending';

export interface SignInFreeModel {
  name: string;
  modality: 'image' | 'video';
  /** Matched against the model's family label. */
  pattern: RegExp;
  status: SignInPerkStatus;
}

export const SIGN_IN_FREE_MODEL_CONFIG: readonly SignInFreeModel[] = [
  { name: 'GPT Image 2.6 Flare', modality: 'image', pattern: /gpt image 2\.6 flare/i, status: 'live' },
  { name: 'Seedream 5.0 Flash', modality: 'image', pattern: /seedream 5\.0 flash/i, status: 'live' },
  // Pending: banana3.live says "free trial only", but the client maps it to Plus.
  { name: 'Nano Banana 3 Lite', modality: 'image', pattern: /nano banana 3 lite/i, status: 'pending' },
  // Pending: happywan4.live says "free · web only"; no Free mapping in the client.
  { name: 'HappyWan Lite', modality: 'video', pattern: /happywan lite/i, status: 'pending' },
];

/** Sign-up credit shown beside the perks, e.g. '$0.10'. Pending: no amount in code or config, so it stays null. */
export const SIGN_UP_CREDIT: string | null = null;

/** The live free models by name, for places without a model catalog (header, Explore). */
export const SIGN_IN_FREE_MODELS: readonly string[] = SIGN_IN_FREE_MODEL_CONFIG.filter(perk => perk.status === 'live').map(perk => perk.name);

/** Whether a model family label is a live free-after-sign-in model of this modality. */
export function isLiveSignInFreeLabel(label: string, modality: string): boolean {
  return SIGN_IN_FREE_MODEL_CONFIG.some(perk => perk.status === 'live' && perk.modality === modality && perk.pattern.test(label));
}
