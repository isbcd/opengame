import { useEffect, useRef, useState } from 'react';
import type { AssetDraft } from './AssetComposer';
import { retireUnclaimedStudioIntent } from './authRecoveryStore';
import { subscribeStudioDraftReset } from './studioDraftSession';

/** Keep guest drafts through initial sign-in, but retire them when leaving an account, even outside Studio. */
export function useStudioDraftBoundary() {
  const studioDrafts = useRef(new Map<string, AssetDraft>());
  const [studioVisit, setStudioVisit] = useState(0);
  // Opening a seeded Studio scene changes studioVisit but must preserve the library draft.
  const [assetLibraryEpoch, setAssetLibraryEpoch] = useState(0);
  useEffect(() => subscribeStudioDraftReset(() => {
    studioDrafts.current.clear();
    setAssetLibraryEpoch(epoch => epoch + 1);
    setStudioVisit(visit => visit + 1);
  }, retireUnclaimedStudioIntent), []);
  return { studioDrafts, studioVisit, setStudioVisit, assetLibraryEpoch };
}
