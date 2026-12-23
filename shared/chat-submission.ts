export const workspaceRetryKey = 'om:sa-workspace-retry';

export type ChatOwner = { user: string; workspace?: string };
type Binding = { owner?: ChatOwner };

export type ChatSubmission = {
  binding: Binding;
  initial?: Promise<ChatOwner | undefined>;
  unconfirmed?: boolean;
  /** Offered only by a conflict shown to the user. Automatic continuations keep the original binding. */
  retry?: ChatOwner;
};

/** One binding per verified session scope. Cold starts and guests acquire their first owner exactly once. */
export function createChatOwners(resolve?: (observed: () => ChatOwner | undefined) => Promise<ChatOwner | undefined>) {
  let binding: Binding = {};
  return {
    capture(guest = false): ChatSubmission {
      // Start a cold read at the user action, before waiting for an upload, save or queue.
      if (binding.owner || !resolve || guest) return { binding };
      // The click's own response can arrive after a newer account has already been published.
      const scope = binding;
      const initial = resolve(() => scope.owner).catch(() => {
        console.warn('Could not read the current account for chat submission');
        return undefined;
      });
      return { binding, initial };
    },
    update(user?: string, workspace?: string) {
      if (!user) {
        if (binding.owner) binding = {};
        return;
      }
      if (binding.owner) binding = {};
      binding.owner = { user, workspace };
    },
  };
}

export function submissionConflict(status: number, data: { code?: unknown; current?: unknown }) {
  if (status === 409 && (data.code === 'DRAFT_OWNER_MISMATCH' || data.code === 'DRAFT_WORKSPACE_MISMATCH')) {
    return data.current;
  }
}

export function manualSubmission(original: ChatSubmission | undefined) {
  if (original?.unconfirmed) return;
  return original?.retry ? { binding: { owner: original.retry } } : original;
}

export async function chatHeaders(submission?: ChatSubmission): Promise<Record<string, string>> {
  if (!submission) return {};
  if (submission.initial) {
    const owner = await submission.initial;
    if (owner) submission.binding = { owner };
    else submission.unconfirmed = true;
    submission.initial = undefined;
  }
  const { binding } = submission;
  if (submission.unconfirmed || !binding.owner) throw new Error('Could not update account');
  return {
    'x-studio-draft-state': binding.owner.workspace ? 'owned' : 'user-only',
    'x-studio-draft-user-id': binding.owner.user,
    ...(binding.owner.workspace && { 'x-studio-draft-workspace-id': binding.owner.workspace }),
  };
}
