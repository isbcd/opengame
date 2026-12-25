import { currentReturnToPath } from '../motion/authRecoveryStore';
import { captureChatSubmission } from '../motion/chatOwner';
import { getPrivateStorageEpoch, getPrivateSwrIdentity, isCurrentPrivateStorageEpoch } from '../motion/swrCache';
import type { ChatOwner, ChatSubmission } from '../../../shared/chat-submission';
import type { SuperAgentDraftSeed } from './optimisticHandoff';

type Draft = Omit<SuperAgentDraftSeed, 'id'>;
type Held = { draft: Draft; revision: number; expires: number };

// Never serialize rejected text, instructions or attachment references into another account's storage.
const held = new WeakMap<NonNullable<ChatSubmission['session']>, Map<string, Held>>();

export function draftRoute(chatId?: string | null, studio?: string | null) {
  return JSON.stringify([currentReturnToPath(), chatId, studio]);
}

function key(owner: ChatOwner, route: string) {
  return JSON.stringify([owner.user, owner.workspace, route]);
}

export function accountMismatch(error: unknown) {
  const conflict = error as { status?: number; code?: string };
  return conflict?.status === 409 && conflict.code === 'DRAFT_OWNER_MISMATCH';
}

export function holdRejectedDraft(route: string, draft: Draft) {
  const owner = draft.submission?.binding.owner;
  const session = draft.submission?.session;
  if (!owner?.user || !session) return;
  const drafts = held.get(session) ?? new Map<string, Held>();
  const id = key(owner, route);
  drafts.delete(id);
  drafts.set(id, { draft, revision: session.revision, expires: Date.now() + 15 * 60_000 });
  if (drafts.size > 16) drafts.delete(drafts.keys().next().value!);
  held.set(session, drafts);
}

export function takeRejectedDraft(route: string) {
  const identity = getPrivateSwrIdentity();
  if (!identity || !isCurrentPrivateStorageEpoch(getPrivateStorageEpoch())) return;
  const submission = captureChatSubmission(true);
  const owner = submission?.binding.owner;
  const session = submission?.session;
  if (!owner || !session || identity !== owner.user + ':' + (owner.workspace ?? '')) return;
  const drafts = held.get(session);
  const id = key(owner, route);
  const saved = drafts?.get(id);
  // A stale tab can still show the original user when the server has already rejected that identity.
  if (!saved || session.revision <= saved.revision) return;
  drafts!.delete(id);
  if (Date.now() < saved.expires) return { ...saved.draft, submission };
}
