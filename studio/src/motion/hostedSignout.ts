import { postStudioLogout } from '../api/amrSession';
import { runWithRequestTimeout } from './requestTimeout';
import type { CloudAccountSummary } from './cloudAccountTypes';
import { beginLaneLogout } from './odSilentSignIn';
import {
  AMR_SIGNOUT_NAVIGATION_TIMEOUT_MS, mergedSignoutEnabled, pendingStudioSignoutOwner, studioSignoutOwner,
} from './odSessionChannel';

/** Wait before creating the local logout marker. Only a matching pre-click request can unblock this action. */
export async function requestStudioLogout(
  account: CloudAccountSummary | null,
  currentAppUserId: string | null | undefined,
  isCurrent: () => boolean,
) {
  let owner = studioSignoutOwner(account?.appUserId);
  // A stale menu still uses Studio's guarded account-conflict recovery.
  const switched = currentAppUserId && owner && currentAppUserId !== owner.appUserId;
  let deadline: number | undefined;
  if (!switched && !owner?.sessionId && mergedSignoutEnabled()) {
    if (!owner?.appUserId) throw new Error('Could not sign out');
    deadline = performance.now() + AMR_SIGNOUT_NAVIGATION_TIMEOUT_MS;
    owner = await pendingStudioSignoutOwner(owner.appUserId);
    if (!owner || !isCurrent() || performance.now() >= deadline) throw new Error('Could not sign out');
  }

  const remaining = () => deadline === undefined ? undefined : Math.max(0, Math.ceil(deadline - performance.now()));
  const budget = remaining();
  if (budget === 0) throw new Error('Could not sign out');
  const pending = beginLaneLogout(account?.userId);
  const outcome = budget === undefined
    ? await postStudioLogout(fetch, owner, Boolean(pending))
    : await runWithRequestTimeout(signal => postStudioLogout(fetch, owner, Boolean(pending), signal), budget);
  return { owner, pending, outcome, remaining };
}
