import { BILLING_RETURN_MARKER, billingReturnPage } from '../../../shared/billing-return-page';
import { currentProductId } from '../../../shared/product-identity';
import { cancelAuthPendingIntent } from './authRecoveryStore';

export function appendStudioReturnPage(params: URLSearchParams) {
  if (typeof window === 'undefined' || currentProductId() !== 'opengame') return;
  const { pathname, search } = window.location;
  params.set('studioReturnPage', billingReturnPage(pathname + search) ?? '/settings/subscription');
}

let refreshAccount = false;
let refreshTasks = false;

// This is a navigation hint, never a payment result or permission to resume work.
export function consumeBillingReturn(clearUpgradeIntent: () => void) {
  if (currentProductId() !== 'opengame') return;
  const url = new URL(window.location.href);
  if (url.searchParams.get(BILLING_RETURN_MARKER) !== '1') return;
  url.searchParams.delete(BILLING_RETURN_MARKER);
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
  cancelAuthPendingIntent();
  clearUpgradeIntent();
  refreshAccount = true;
  refreshTasks = true;
}

export function takeBillingAccountRefresh() {
  const pending = refreshAccount;
  refreshAccount = false;
  return pending;
}

export function takeBillingTaskRefresh() {
  const pending = refreshTasks;
  refreshTasks = false;
  return pending;
}
