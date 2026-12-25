import type { AssetDraft } from './AssetComposer';
import {
  armGuestStudioAutoSubmit, clearGuestStudioAutoSubmit, currentReturnToPath,
  readPendingGuestStudioAutoSubmit, PENDING_DRAFT_TTL_MS, readPersistedStudioDrafts,
} from './authRecoveryStore';
import { useRef, useState } from 'react';
import { isDesktopApp } from '../utils/platformHost';
import { hostedPopupApi } from '../utils/hostedPopup';
import type { CloudAccountSummary } from './cloudAccountTypes';
import { getPrivateAccountLeaveEpoch } from './swrCache';
import { claimTicket, confirmedOwner, issueTicket, logoutRevision, ownsSend, redirectOwner, takeReceipt, type SendOwner } from '../utils/loginResume';

const ticketKey = 'om:studio-generation-ticket.v1';
export type GenerationResume = (mode: 'popup' | 'redirect' | 'interrupted', account?: CloudAccountSummary) => void | false | string;
export type GenerationClaim = { owner: SendOwner; requestIds: string[]; model: string; input: string; draftKey: string };
// An in-place confirmation cannot survive a document reload.
let popup: { ticket: string; owner: SendOwner } | undefined;

// The desktop bridge starts its own external flow and never opens the Studio dialog.
export function usesGenerationDialog() {
  return Boolean(hostedPopupApi) && !isDesktopApp();
}

// Keep the editor mounted during account refreshes, but never let the cached
// scope alone authorize a manual send while the live account is unavailable.
export function canSendStudioDraft(account: CloudAccountSummary | null) {
  if (!usesGenerationDialog()) return true;
  const owner = account && confirmedOwner(account);
  return Boolean(owner && ownsSend(owner));
}

export function useGenerationClaim() {
  const waiting = useRef(false);
  const [pending, setPending] = useState(false);
  return { pending, waiting, setWaiting(value: boolean) {
    waiting.current = value;
    setPending(value);
  } };
}

export function snapshot(draft: AssetDraft) {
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
  return (mode, account) => {
    if (used) return false;
    used = true;
    try {
      if (!model || currentReturnToPath() !== returnTo || getPrivateAccountLeaveEpoch() !== leaveEpoch ||
          Date.now() - savedAt > PENDING_DRAFT_TTL_MS) return false;
      const saved = readPersistedStudioDrafts<AssetDraft>()[draftKey];
      if (!saved || snapshot(saved) !== input) return false;
      const owner = account && confirmedOwner(account);
      if (mode === 'popup' && (!owner || !ownsSend(owner))) return false;
      const ticket = issueTicket(ticketKey);
      popup = owner ? { ticket, owner } : undefined;
      const requestIds = Array.from({ length: draft.batchCount ?? 1 }, () => crypto.randomUUID());
      armGuestStudioAutoSubmit(draftKey, model, {
        ticket, returnTo, input, savedAt, revision: logoutRevision(), requestIds, reviewOnly: mode === 'interrupted',
      });
      if (readPendingGuestStudioAutoSubmit(draftKey)?.ticket !== ticket) return false;
      return ticket;
    } catch {
      console.warn('[auth] Could not prepare the Studio generation for sign-in.');
      return false;
    }
  };
}

export async function consumeGenerationResume(
  draftKey: string, model: string, draft: AssetDraft, lowBalance: boolean,
  submit: (claim?: GenerationClaim) => void, showBalance: () => void,
  lock?: ReturnType<typeof useGenerationClaim>,
) {
  const entry = readPendingGuestStudioAutoSubmit(draftKey, Date.now(), model);
  if (!entry) return;
  const { ticket, input, returnTo, requestIds, savedAt } = entry;
  clearGuestStudioAutoSubmit(draftKey);
  if (!ticket) return submit();
  const local = popup?.ticket === ticket ? popup.owner : undefined;
  if (local) popup = undefined;
  const owner = local ?? redirectOwner(ticket, entry.revision);
  if (!owner || !requestIds?.length || !savedAt || !input) return;
  try {
    if ((!local && !takeReceipt(ticket)) || entry.reviewOnly || !ownsSend(owner)) return;
    lock?.setWaiting(true);
    // A duplicated tab inherits sessionStorage. Claim before any billing UI or request.
    await navigator.locks.request(ticketKey, () => {
      if (!claimTicket(ticketKey, ticket)) return;
      const saved = readPersistedStudioDrafts<AssetDraft>()[draftKey];
      if (!saved || snapshot(saved) !== input || !ownsSend(owner) || Date.now() - savedAt > PENDING_DRAFT_TTL_MS ||
          currentReturnToPath() !== returnTo || snapshot(draft) !== input) return;
      if (lowBalance) showBalance();
      else submit({ owner, requestIds, input, model, draftKey });
    });
  } catch {
    console.warn('[auth] Could not claim the pending Studio generation.');
  } finally {
    lock?.setWaiting(false);
  }
}
