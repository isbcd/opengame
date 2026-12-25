import type { AssetDraft } from './AssetComposer';
import {
  armGuestStudioAutoSubmit, clearGuestStudioAutoSubmit, currentReturnToPath,
  hasPendingGuestStudioAutoSubmit, PENDING_DRAFT_TTL_MS, readPersistedStudioDrafts,
} from './authRecoveryStore';
import { GUEST_STUDIO_AUTOSUBMIT_KEY, studioSessionStorage } from './studioDraftSession';
import { getPrivateAccountLeaveEpoch, getPrivateStorageEpoch, getPrivateSwrIdentity, isCurrentPrivateStorageEpoch } from './swrCache';

// Only the active login can issue a ticket. Never copy draft content into shared storage.
const ticketKey = 'om:studio-generation-ticket.v1';
export type GenerationResume = (mode: 'popup' | 'redirect') => void;

function snapshot(draft: AssetDraft) {
  return JSON.stringify([
    draft.modality, draft.prompt, draft.references, draft.parameters, draft.capabilityOptions,
    draft.shotPreferences, draft.relight, draft.batchCount ?? 1, draft.target?.versionId,
  ]);
}

export function prepareGenerationResume(draftKey: string, model: string | undefined, draft: AssetDraft): GenerationResume {
  const returnTo = currentReturnToPath();
  const leaveEpoch = getPrivateAccountLeaveEpoch();
  const savedAt = Date.now();
  const input = snapshot(draft);
  let used = false;
  clearGuestStudioAutoSubmit();
  return mode => {
    if (used) return;
    used = true;
    if (!model || currentReturnToPath() !== returnTo || getPrivateAccountLeaveEpoch() !== leaveEpoch ||
        (mode === 'popup' && !getPrivateSwrIdentity()) || Date.now() - savedAt > PENDING_DRAFT_TTL_MS) return;
    const saved = readPersistedStudioDrafts<AssetDraft>()[draftKey];
    if (!saved || snapshot(saved) !== input) return;
    try {
      const ticket = crypto.randomUUID();
      localStorage.setItem(ticketKey, ticket);
      armGuestStudioAutoSubmit(draftKey, model, { ticket, returnTo, input, savedAt });
    } catch {
      // Without shared storage a duplicated tab cannot be excluded. Keep the manual draft.
    }
  };
}

export async function consumeGenerationResume(
  draftKey: string, model: string, draft: AssetDraft, lowBalance: boolean,
  submit: (resumed: boolean) => void, showBalance: () => void,
) {
  if (!hasPendingGuestStudioAutoSubmit(draftKey, Date.now(), model)) return;
  const storage = studioSessionStorage();
  const raw = storage?.getItem(GUEST_STUDIO_AUTOSUBMIT_KEY);
  if (!raw) return;
  const { ticket, input, returnTo } = JSON.parse(raw);
  clearGuestStudioAutoSubmit(draftKey);
  if (!ticket) return submit(false);
  const epoch = getPrivateStorageEpoch();
  try {
    // A duplicated tab inherits sessionStorage. Claim the shared ticket before any billing UI or request.
    await navigator.locks.request(ticketKey, () => {
      if (localStorage.getItem(ticketKey) !== ticket) return;
      localStorage.removeItem(ticketKey);
      if (!getPrivateSwrIdentity() || !isCurrentPrivateStorageEpoch(epoch) ||
          currentReturnToPath() !== returnTo || snapshot(draft) !== input) return;
      if (lowBalance) showBalance();
      else submit(true);
    });
  } catch {
    // Fail closed when the browser cannot arbitrate ownership.
  }
}
