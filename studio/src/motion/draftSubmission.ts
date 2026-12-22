import type { CloudAccountSummary } from './cloudAccountTypes';

type HeadersSnapshot = Readonly<Record<string, string>>;
const empty: HeadersSnapshot = {};
let current = empty;

// Keep the last confirmed identity during refreshes. A guest can bind on first sign-in.
export function bindDraftAccount(account: CloudAccountSummary | null) {
  if (!account || account.state === 'signed-out' || account.state === 'reauth-required') {
    current = empty;
  } else if (account.state === 'signed-in' && account.userId && account.activeWorkspace?.id) {
    current = { 'x-studio-draft-user-id': account.userId, 'x-studio-draft-workspace-id': account.activeWorkspace.id };
  }
}

export function draftOwner(headers = current): string | undefined {
  const user = headers['x-studio-draft-user-id'];
  return user ? JSON.stringify([user, headers['x-studio-draft-workspace-id']]) : undefined;
}

export function draftHeaders(): HeadersSnapshot {
  return current;
}
