import type { CloudAccountSummary } from './cloudAccountTypes';
import { getCachedCloudDisklessMode, isKnownCloudGuest } from '../utils/cloudRuntime';

type DraftHeaders = Readonly<Record<string, string>>;
const unconfirmed = { 'x-studio-draft-state': 'unconfirmed' };
const local = {};
let guest = false;
let owner: DraftHeaders = unconfirmed;

// Never infer ownership from the last tab's cache, the email address or an AMR ID.
export function bindDraftAccount(account: CloudAccountSummary | null) {
  guest = account?.state === 'signed-out';
  const user = account?.userId, workspace = account?.activeWorkspace?.id;
  if (account?.state !== 'signed-in' || !user || !workspace) owner = unconfirmed;
  else if (owner['x-studio-draft-user-id'] !== user || owner['x-studio-draft-workspace-id'] !== workspace) {
    owner = { 'x-studio-draft-state': 'owned', 'x-studio-draft-user-id': user, 'x-studio-draft-workspace-id': workspace };
  }
}

export function draftHeaders(): DraftHeaders {
  return owner === unconfirmed && !getCachedCloudDisklessMode() ? local : owner;
}

export function submissionOwner() {
  const headers = draftHeaders();
  if (headers === local) return 'local';
  if (headers === unconfirmed) return guest || isKnownCloudGuest() ? 'guest' : 'unknown';
  return JSON.stringify([headers['x-studio-draft-user-id'], headers['x-studio-draft-workspace-id']]);
}

export function captureSubmission() {
  const original = draftHeaders();
  return () => original === draftHeaders();
}
