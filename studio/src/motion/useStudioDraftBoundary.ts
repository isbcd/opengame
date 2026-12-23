import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { AssetDraft } from './AssetComposer';
import { readPrivateView, subscribePrivateView } from './privateSession';
import { getPrivateSwrIdentity } from './swrCache';
import { clearGuestStudioAutoSubmit, retireUnclaimedStudioIntent } from './authRecoveryStore';
import { subscribeStudioDraftReset } from './studioDraftSession';

/** A guest navigation into login must keep the one-shot intent until the account is known. */
function leaveSignedInPage() {
  if (getPrivateSwrIdentity()) clearGuestStudioAutoSubmit();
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
  // The first labelled response can establish an owner before cache hydration.
  // Retire the map and both composers together, before any layout effect can save.
  const revision = useSyncExternalStore(subscribePrivateView, () => readPrivateView().revision);
  const studioDrafts = useMemo(() => ({ revision, current: new Map<string, AssetDraft>() }), [revision]);
  const [studioVisit, setStudioVisit] = useState(0);
  // Opening a seeded Studio scene changes studioVisit but must preserve the library draft.
  const [assetLibraryEpoch, setAssetLibraryEpoch] = useState(0);
  useEffect(() => subscribeStudioDraftReset(() => {
    studioDrafts.current.clear();
    setAssetLibraryEpoch(epoch => epoch + 1);
    setStudioVisit(visit => visit + 1);
  }, retireUnclaimedStudioIntent), [studioDrafts]);
  return { studioDrafts, studioVisit: studioVisit + revision, setStudioVisit, assetLibraryEpoch: assetLibraryEpoch + revision };
}
