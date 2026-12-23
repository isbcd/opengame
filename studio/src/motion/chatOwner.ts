import { createChatOwners } from '../../../shared/chat-submission';
import { getCachedCloudDisklessMode, hasDocumentCloudAuthMeta, isKnownCloudGuest } from '../utils/cloudRuntime';
import { isDesktopApp } from '../utils/platformHost';
import type { CloudAccountSummary } from './cloudAccountTypes';

const owners = createChatOwners(async () => {
  if (isKnownCloudGuest()) return;
  const { readHostedAccountSummary } = await import('./AccountSettings');
  // Join startup hydration. A failed read may be transient, so retry the read, never the write.
  const account = await readHostedAccountSummary(false, true)
    .catch(() => readHostedAccountSummary(false, true));
  if (account?.state === 'signed-in' && account.userId && account.activeWorkspace?.id) {
    return { user: account.userId, workspace: account.activeWorkspace.id };
  }
});

export function bindChatAccount(account: CloudAccountSummary | null) {
  if (account?.state === 'signed-in') {
    if (account.userId && account.activeWorkspace?.id) owners.update(account.userId, account.activeWorkspace.id);
  } else if (!account || account.state === 'signed-out') owners.update();
}

export function captureChatSubmission() {
  if (isDesktopApp() || !(getCachedCloudDisklessMode() || hasDocumentCloudAuthMeta())) return;
  return owners.capture();
}
