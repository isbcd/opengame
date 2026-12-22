import { CARRY_GUEST_SEND_DRAFT_KEY as GUEST_SEND_DRAFT_KEY, STUDIO_LOGOUT_REVISION } from '../../../shared/draft-carry';
import { readStorage, storageLifetime, writeStorage } from '../gameHostBoundary/storage';
import { currentReturnToPath, matchesAuthReturnPath } from '../motion/authRecoveryStore';
import { getPrivateSwrIdentity, subscribePrivateStorageInvalidation } from '../motion/swrCache';

export type GuestDraftReturn = {
  text: string;
  returnTo: string;
  savedAt: number;
  logoutRevision?: string | null;
  promptLink?: { owner: string | null };
};

export const PENDING_PROMPT_LINK_KEY = 'om:sa-pending-prompt-link';
const RETURN_TTL_MS = 10 * 60_000;
let pendingReturn: GuestDraftReturn | null = null;

export function guestLogoutRevision() {
  // The mounted Game host already binds its pending intent to the session owner.
  try { return storageLifetime() ? null : readStorage('local', STUDIO_LOGOUT_REVISION); }
  catch {
    // fail-open: blocked local storage must not prevent sign-in.
    return null;
  }
}

// Call immediately before redirecting. The cancellation callback only removes this exact backup.
export function saveGuestSendDraft<T extends { text: string }>(draft: T) {
  const serialized = JSON.stringify({
    ...draft, savedAt: Date.now(), returnTo: currentReturnToPath(), logoutRevision: guestLogoutRevision(),
  });
  try {
    writeStorage('session', GUEST_SEND_DRAFT_KEY, serialized);
  } catch {
    // fail-open: a blocked store must not prevent sign-in.
    return;
  }
  return () => {
    try {
      if (readStorage('session', GUEST_SEND_DRAFT_KEY) === serialized) writeStorage('session', GUEST_SEND_DRAFT_KEY, null);
    } catch {
      // fail-open: storage may have become unavailable while the modal was open.
    }
  };
}

function unexpiredReturn(draft: GuestDraftReturn | null): draft is GuestDraftReturn {
  if (!draft || typeof draft.text !== 'string' || !Number.isFinite(draft.savedAt)) return false;
  const age = Date.now() - draft.savedAt;
  return age >= 0 && age < RETURN_TTL_MS && typeof draft.returnTo === 'string'
    && draft.returnTo.startsWith('/')
    && (draft.logoutRevision ?? null) === guestLogoutRevision();
}

// A linked return still needs an asynchronous tab claim after boot. Keep its
// original expiry and session entry until the composer can start that claim.
export function takeGuestSendDraft(boot = false): GuestDraftReturn | null {
  const claimed = pendingReturn;
  pendingReturn = null;
  try {
    const raw = readStorage('session', GUEST_SEND_DRAFT_KEY);
    let preserve = false;
    try {
      const draft = raw === null ? claimed : JSON.parse(raw) as GuestDraftReturn;
      if (!unexpiredReturn(draft)) return null;
      const here = matchesAuthReturnPath(draft.returnTo);
      // Back can cross another Studio page, but a guest login on that other
      // page must still consume the unrelated return before it can be reused.
      const link = draft.promptLink;
      preserve = raw !== null && Boolean(link && (here ? boot : link.owner === getPrivateSwrIdentity()));
      return here && !preserve ? draft : null;
    } finally {
      if (raw !== null && !preserve) writeStorage('session', GUEST_SEND_DRAFT_KEY, null);
    }
  } catch {
    // fail-open: discard unreadable backups and continue with an empty composer.
    return null;
  }
}

// The first document must claim the return before any lazy studio route mounts.
export function claimGuestSendDraft() {
  pendingReturn = takeGuestSendDraft(true);
}

export function discardGuestSendDraft() {
  pendingReturn = null;
  try { writeStorage('session', GUEST_SEND_DRAFT_KEY, null); } catch {
    // fail-open: a blocked session store must not interrupt account teardown.
  }
}

subscribePrivateStorageInvalidation(leavingAccount => {
  if (!leavingAccount) return claimGuestSendDraft();
  discardGuestSendDraft();
  // This module boots on every page, including routes that never load the composer.
  try { writeStorage('session', PENDING_PROMPT_LINK_KEY, null); } catch {
    // fail-open: unavailable storage must not interrupt account teardown.
  }
});
