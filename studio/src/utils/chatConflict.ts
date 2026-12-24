import { currentReturnToPath, matchesAuthReturnPath } from '../motion/authRecoveryStore';
import { readStorage, writeStorage } from '../gameHostBoundary/storage';
import { getPrivateSwrIdentity } from '../motion/swrCache';
import { captureChatSubmission } from '../motion/chatOwner';
import { parseWorkspaceRetry, workspaceRetryKey, type ChatOwner, type ChatSubmission } from '../../../shared/chat-submission';
import type { Translate } from '../i18n/I18n';

// Restore text only, never a command, an attachment or an automatic retry.
export function takeWorkspaceRetry(restore: (text: string) => boolean) {
  try {
    const raw = readStorage('session', workspaceRetryKey);
    if (!raw) return;
    const owner = captureChatSubmission()?.binding.owner;
    if (!owner) return;
    const saved = parseWorkspaceRetry(raw);
    if (saved && saved.user === owner.user && (saved.card || saved.workspace !== owner.workspace || !matchesAuthReturnPath(saved.route))) return;
    if (saved?.user === owner.user && !restore(saved.text)) return;
    writeStorage('session', workspaceRetryKey, null);
    if (saved?.user === owner.user) return saved.text;
  } catch {
    // fail-open: Storage is optional. Never replay a malformed draft.
  }
}

// An action card already holds the instructions. Keep only its locator across a workspace reload.
export function hasCardRetry(card: string) {
  try {
    const saved = parseWorkspaceRetry(readStorage('session', workspaceRetryKey));
    return saved?.card === card && getPrivateSwrIdentity() === `${saved.user}:${saved.workspace}` && matchesAuthReturnPath(saved.route);
  } catch {
    // fail-open: Storage is optional. The live card can still retry.
    return false;
  }
}
export function clearCardRetry(card: string) {
  try {
    if (hasCardRetry(card)) writeStorage('session', workspaceRetryKey, null);
  } catch {
    // fail-open: The in-memory card has already finished.
  }
}

export function chatConflict(error: unknown, t: Translate, submission?: ChatSubmission, text?: string, card?: string) {
  const conflict = error as { status?: number; code?: string; current?: ChatOwner & { label: string } };
  if (conflict?.status !== 409 || !conflict.current) return;
  const { user, workspace, label } = conflict.current;
  if (conflict.code === 'DRAFT_WORKSPACE_MISMATCH') {
    if ((text || card) && user === submission?.binding.owner?.user && user === captureChatSubmission()?.binding.owner?.user) {
      try {
        writeStorage('session', workspaceRetryKey, JSON.stringify({
          user, workspace, text: text ?? '', card, route: currentReturnToPath(), expires: Date.now() + 15 * 60_000,
        }));
      } catch {
        // fail-open: The live composer still owns the text when storage is disabled.
      }
    }
    return t('Your workspace changed. Refresh the page and send again.');
  }
  if (conflict.code !== 'DRAFT_OWNER_MISMATCH') return;
  if (submission) submission.retry = { user, workspace };
  return t('You are now signed in as {account}. Sending again will use this account and charge its credits.', { account: label });
}
