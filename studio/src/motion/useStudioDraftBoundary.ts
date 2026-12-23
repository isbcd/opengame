import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { AssetDraft } from './AssetComposer';
import { getPrivateSwrIdentity } from './swrCache';
import { clearGuestStudioAutoSubmit, retireUnclaimedStudioIntent } from './authRecoveryStore';
import { readStudioDraftEpoch, subscribeStudioDraftReset } from './studioDraftSession';

/** A guest navigation into login must keep the one-shot intent until the account is known. */
function leaveSignedInPage() {
  if (getPrivateSwrIdentity()) clearGuestStudioAutoSubmit();
}

function subscribe(listener: () => void) {
  return subscribeStudioDraftReset(listener, retireUnclaimedStudioIntent);
}

export function useStudioDraftBoundary(pathname = window.location.pathname) {
  const previousPath = useRef(pathname);
  useLayoutEffect(() => {
    if (previousPath.current !== pathname) leaveSignedInPage();
    previousPath.current = pathname;
  }, [pathname]);
  useEffect(() => {
    window.addEventListener('pagehide', leaveSignedInPage);
    return () => window.removeEventListener('pagehide', leaveSignedInPage);
  }, []);
  // Opening a seeded scene changes studioVisit but must preserve the library draft.
  const assetLibraryEpoch = useSyncExternalStore(subscribe, readStudioDraftEpoch);
  const studioDrafts = useMemo(() => ({ assetLibraryEpoch, current: new Map<string, AssetDraft>() }), [assetLibraryEpoch]);
  const [studioVisit, setStudioVisit] = useState(0);
  return { studioDrafts, studioVisit: studioVisit + assetLibraryEpoch, setStudioVisit, assetLibraryEpoch };
}
