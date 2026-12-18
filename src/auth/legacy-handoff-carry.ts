/**
 * Hooks of the application host's hand-off page, which carries local data to the merged host in the URL fragment
 * `#og_carry=<base64url(UTF-8 JSON)>`. The fragment never reaches a server or an access log.
 *
 * Contract (merged-site hand-off, A/B/C):
 * - Drafts (B, `shared/draft-carry.ts`): `DRAFT_CARRY_COLLECTOR_SOURCE`, a self-contained function source called as
 *   `(source)(window, { products })`. It reads the drafts and the account scope, applies the size limit and priorities,
 *   and returns `{ value }`, the base64url fragment value (empty when there is nothing to carry).
 * - Products (C): a self-contained function `(localStorage) => unknown[]`, inlined with `Function#toString`; its list is
 *   passed to the draft collector, which places it in the payload.
 *
 * Until those land, the defaults below carry nothing.
 */

/** Upper bound of the fragment value the page appends (base64url characters), as in `shared/draft-carry.ts`. */
export const LEGACY_HANDOFF_CARRY_MAX_CHARS = 32 * 1024;

/** Source of `(win, { products }) => { value: string }`; must not reference anything outside itself. */
export type LegacyHandoffCarryCollectorSource = string;

/** Reads the "My products" list; self-contained, inlined with `Function#toString`. */
export type LegacyHandoffProductCollector = (local: Storage) => unknown[];

/** Default draft collector source: carries nothing. */
export const STUB_CARRY_COLLECTOR_SOURCE: LegacyHandoffCarryCollectorSource = 'function collectOgCarry() { return { value: \'\' }; }';

/** Default product collector: carries nothing. */
export const collectLegacyHandoffProducts: LegacyHandoffProductCollector = function collectLegacyHandoffProducts() {
  return [];
};
