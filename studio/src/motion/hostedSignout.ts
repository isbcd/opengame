import { useSyncExternalStore } from 'react';
import { postStudioLogout } from '../api/amrSession';
import { runWithRequestTimeout } from './requestTimeout';
import type { CloudAccountSummary } from './cloudAccountTypes';
import { beginLaneLogout } from './odSilentSignIn';
import {
  AMR_SIGNOUT_NAVIGATION_TIMEOUT_MS, mergedSignoutEnabled, pendingStudioSignoutOwner, studioSignoutOwner, type SignoutMode,
} from './odSessionChannel';

// Settings and the account menu can be open at the same time. Keep one
// operation per page, including when a second control mounts during the wait.
let active: Promise<CloudAccountSummary> | undefined;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const isSigningOut = () => active !== undefined;
export const useSigningOut = () => useSyncExternalStore(subscribe, isSigningOut, () => false);

export function shareHostedSignout(start: () => Promise<CloudAccountSummary>) {
  if (!mergedSignoutEnabled()) return start();
  if (active) return active;
  active = start().finally(() => {
    active = undefined;
    listeners.forEach(listener => listener());
  });
  listeners.forEach(listener => listener());
  return active;
}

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
  let mode: SignoutMode = 'recheck';
  if (!switched && !owner?.sessionId && mergedSignoutEnabled()) {
    deadline = performance.now() + AMR_SIGNOUT_NAVIGATION_TIMEOUT_MS;
    mode = 'studio-only';
    if (owner) {
      const result = await pendingStudioSignoutOwner(owner.appUserId);
      if (!result || !isCurrent()) throw new Error('Could not sign out');
      if (result !== 'studio-only') {
        owner = result;
        mode = 'direct';
      }
    }
  }

  const remaining = () => deadline === undefined ? undefined : Math.max(0, Math.ceil(deadline - performance.now()));
  const budget = remaining();
  if (budget === 0) throw new Error('Could not sign out');
  const pending = beginLaneLogout(account?.userId);
  const outcome = budget === undefined
    ? await postStudioLogout(fetch, owner, Boolean(pending))
    : await runWithRequestTimeout(signal => postStudioLogout(fetch, owner, Boolean(pending), signal), budget);
  return { owner, pending, outcome, remaining, mode };
}
