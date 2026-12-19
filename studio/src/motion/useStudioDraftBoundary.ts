import { useEffect, useRef, useState } from 'react';
import { safeSessionStorage } from '../utils/safeStorage';
import type { AssetDraft } from './AssetComposer';
import { clearGuestStudioAutoSubmit, STUDIO_DRAFTS_STORAGE_KEY } from './authRecoveryStore';
import { subscribePrivateStorageInvalidation } from './swrCache';

/** Keep guest drafts through initial sign-in, but retire them when leaving an account, even outside Studio. */
export function useStudioDraftBoundary() {
  const studioDrafts = useRef(new Map<string, AssetDraft>());
  const [studioVisit, setStudioVisit] = useState(0);
  useEffect(() => subscribePrivateStorageInvalidation(leavingAccount => {
    if (!leavingAccount) return;
    studioDrafts.current.clear();
    clearGuestStudioAutoSubmit();
    setStudioVisit(visit => visit + 1);
    safeSessionStorage()?.removeItem(STUDIO_DRAFTS_STORAGE_KEY);
  }), []);
  return { studioDrafts, studioVisit, setStudioVisit };
}
