import { getPrivateStorageEpoch, getPrivateSwrIdentity, isCurrentPrivateStorageEpoch } from '../motion/swrCache';
import type { CloudAccountSummary } from '../motion/cloudAccountTypes';

export type GuestAgentOwner = { user: string; workspace: string; epoch: number };

export function confirmedAgentOwner(account: CloudAccountSummary): GuestAgentOwner | null {
  const user = account.userId;
  const workspace = account.activeWorkspace?.id;
  if (account.state !== 'signed-in' || !user || !workspace) return null;
  return { user, workspace, epoch: getPrivateStorageEpoch() };
}

export function ownsAgentSend(owner: GuestAgentOwner) {
  return getPrivateSwrIdentity() === owner.user + ':' + owner.workspace && isCurrentPrivateStorageEpoch(owner.epoch);
}

// Assertions only. The authenticated server session selects the workspace.
export function agentOwnerHeaders(owner?: GuestAgentOwner): Record<string, string> {
  if (!owner) return {};
  if (!ownsAgentSend(owner)) throw Object.assign(new Error('The active workspace changed.'), { code: 'DRAFT_OWNER_MISMATCH' });
  return {
    'x-studio-draft-state': 'owned',
    'x-studio-draft-user-id': owner.user,
    'x-studio-draft-workspace-id': owner.workspace,
  };
}
