import { currentProductId } from '../../../shared/product-identity';
import { billingStudioPath } from '../../../shared/billing-return';
import { getCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { clearGuestStudioAutoSubmit, readAuthPendingDraft, saveAuthPendingDraft } from './authRecoveryStore';

export function appendBillingStudioPath(params: URLSearchParams) {
  if (typeof window === 'undefined' || currentProductId() !== 'opengame') return;
  params.set('studioReturnPage', billingStudioPath(window.location.pathname + window.location.search));
}

// Capture before router redirects or query cleanup. This is only a read hint,
// never evidence of a completed payment or permission to run a pending task.
export const isBillingReturn = typeof window !== 'undefined' && currentProductId() === 'opengame' && getCachedCloudDisklessMode()
  && new URLSearchParams(window.location.search).get('billingReturn') === '1';

export function prepareBillingReturn() {
  if (!isBillingReturn) return;
  clearGuestStudioAutoSubmit();
  const pending = readAuthPendingDraft();
  if (pending?.autoResume) saveAuthPendingDraft({ ...pending, autoResume: false });
  const url = new URL(window.location.href);
  url.searchParams.delete('billingReturn');
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
}
