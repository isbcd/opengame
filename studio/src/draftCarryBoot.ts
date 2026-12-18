import { restoreHandoffProducts } from './scenario/productLibrary';
import { applyDraftCarry, takeCarriedProducts } from './utils/draftCarry';

// Imported by the entry right after `publicBaseBoot`, so drafts carried from the original host are written back and
// the `#og_carry` fragment is cleared before any module reads the address bar or a route renders. Inactive without the
// public base element.
applyDraftCarry();

const carry = takeCarriedProducts();
if (carry && restoreHandoffProducts(carry.products, carry.scope)) {
  // The server checks the carried owner against the live session. Keep the scoped queue for a later retry on failure.
  void import('./scenario/productStore')
    .then(({ importHandoffProducts }) => importHandoffProducts(carry.scope))
    .catch(() => console.warn('[products] Deferred handoff import'));
}
