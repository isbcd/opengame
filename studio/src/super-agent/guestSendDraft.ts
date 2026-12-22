import { STUDIO_LOGOUT_REVISION } from '../../../shared/draft-carry';
import { readStorage, storageLifetime, writeStorage } from '../gameHostBoundary/storage';
import { matchesAuthReturnPath } from '../motion/authRecoveryStore';
import { subscribePrivateStorageInvalidation } from '../motion/swrCache';
import type { GameCard } from '../../../shared/game-contract';
import type { SuperAgentResourceAttachment } from '../../../shared/super-agent';
import type { ModeComposerOptions } from './ModeComposerControls';
import type { SuperAgentCreationModeId } from './ModeResourceShowcase';

export const GUEST_SEND_DRAFT_KEY = 'om:sa-guest-send-draft';
export type GuestSendDraft = {
  text: string;
  example: boolean;
  gameTemplate: GameCard | null;
  designTemplate?: SuperAgentResourceAttachment;
  projectStarterId?: string;
  modeId?: SuperAgentCreationModeId | null;
  modeOptions?: ModeComposerOptions;
  appliedMoneyDefaultPortrait?: boolean;
  returnTo: string;
  savedAt: number;
  logoutRevision?: string | null;
};

// Only public template metadata belongs in the redirect backup, never private workspace resources.
export function guestDesignTemplate(item?: SuperAgentResourceAttachment): SuperAgentResourceAttachment | undefined {
  if (item?.kind !== 'design-template' || typeof item.id !== 'string' || !item.id || typeof item.title !== 'string') return;
  const { id, title, kind, scenario } = item;
  return { id, title, kind, scenario: typeof scenario === 'string' ? scenario : undefined };
}

const RETURN_TTL_MS = 10 * 60_000;
let pendingReturn: GuestSendDraft | null = null;

export function guestLogoutRevision() {
  // The mounted Game host already binds its pending intent to the session owner.
  try { return storageLifetime() ? null : readStorage('local', STUDIO_LOGOUT_REVISION); }
  catch { return null; }
}

function validReturn(draft: GuestSendDraft | null): draft is GuestSendDraft {
  if (!draft || typeof draft.text !== 'string' || !Number.isFinite(draft.savedAt)) return false;
  const age = Date.now() - draft.savedAt;
  return age >= 0 && age < RETURN_TTL_MS && typeof draft.returnTo === 'string'
    && draft.returnTo.startsWith('/') && matchesAuthReturnPath(draft.returnTo)
    && (draft.logoutRevision ?? null) === guestLogoutRevision();
}

// Consume the session entry before validation, even on the wrong route or an invalid return.
export function takeGuestSendDraft(): GuestSendDraft | null {
  const claimed = pendingReturn;
  pendingReturn = null;
  try {
    const raw = readStorage('session', GUEST_SEND_DRAFT_KEY);
    if (raw !== null) writeStorage('session', GUEST_SEND_DRAFT_KEY, null);
    const draft = raw === null ? claimed : JSON.parse(raw) as GuestSendDraft;
    return validReturn(draft) ? draft : null;
  } catch { return null; }
}

// The first document must claim the return before any lazy studio route mounts.
export function claimGuestSendDraft() {
  pendingReturn = takeGuestSendDraft();
}

export function discardGuestSendDraft() {
  pendingReturn = null;
  try { writeStorage('session', GUEST_SEND_DRAFT_KEY, null); } catch { /* Storage may be unavailable. */ }
}

subscribePrivateStorageInvalidation(leavingAccount => {
  if (leavingAccount) discardGuestSendDraft();
  else claimGuestSendDraft();
});
