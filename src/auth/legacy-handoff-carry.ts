/**
 * Local data the application-host sign-in hand-off page carries to the merged host in the URL fragment
 * `#og_carry=<base64url(UTF-8 JSON)>`. The fragment never reaches a server or an access log.
 *
 * Contract (merged-site hand-off, A/B/C): `{ v: 1, drafts: { <storage key>: <value> }, products: [...] }`, at most
 * {@link LEGACY_HANDOFF_CARRY_MAX_BYTES} of JSON. Drafts (B) and the product list (C) are read by collectors that run
 * inside the hand-off page. The page inlines each collector with `Function#toString`, so a collector must be a
 * self-contained function: no imports, closures or module-level values, only its arguments and browser globals.
 * The collectors below are stubs that carry nothing until the draft and product work replaces their bodies.
 *
 * Collectors and the encoder are browser code: no Node built-ins.
 */

export const LEGACY_HANDOFF_CARRY_VERSION = 1;
/** Upper bound of the carried JSON in UTF-8 bytes. */
export const LEGACY_HANDOFF_CARRY_MAX_BYTES = 32 * 1024;

export interface LegacyHandoffCarry {
  readonly v: typeof LEGACY_HANDOFF_CARRY_VERSION;
  readonly drafts: Record<string, unknown>;
  readonly products: unknown[];
}

/** Reads the drafts to carry within `maxBytes` of JSON, dropping lower-priority entries itself when over. */
export type LegacyHandoffDraftCollector = (local: Storage, session: Storage, maxBytes: number) => Record<string, unknown>;
/** Reads the product list to carry within `maxBytes` of JSON. */
export type LegacyHandoffProductCollector = (local: Storage, maxBytes: number) => unknown[];

/** Stub draft collector (B replaces the body). Self-contained: see the module note. */
export const collectLegacyHandoffDrafts: LegacyHandoffDraftCollector = function collectLegacyHandoffDrafts() {
  return {};
};

/** Stub product collector (C replaces the body). Self-contained: see the module note. */
export const collectLegacyHandoffProducts: LegacyHandoffProductCollector = function collectLegacyHandoffProducts() {
  return [];
};

/**
 * The URL fragment for a carry (`#og_carry=...`), or an empty string when there is nothing to carry. Over the byte
 * limit it drops the products, then everything, so the hand-off itself never fails on local data.
 * Self-contained: the hand-off page inlines it.
 */
export function encodeLegacyHandoffCarry(carry: LegacyHandoffCarry, maxBytes: number): string {
  const encode = (value: LegacyHandoffCarry): string | null => {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    if (bytes.length > maxBytes) return null;
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const hasDrafts = Object.keys(carry.drafts).length > 0;
  if (!hasDrafts && carry.products.length === 0) return '';
  const encoded = encode(carry) ?? (hasDrafts ? encode({ v: carry.v, drafts: carry.drafts, products: [] }) : null);
  return encoded ? `#og_carry=${encoded}` : '';
}
