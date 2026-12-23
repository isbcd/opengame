export type ChatOwner = { user: string; workspace: string };
type Binding = { owner?: ChatOwner };

export type ChatSubmission = {
  binding: Binding;
  initial?: Promise<ChatOwner | undefined>;
  /** Offered only by a conflict shown to the user. Automatic continuations keep the original binding. */
  retry?: ChatOwner;
};

/** One binding per verified session scope. Cold starts and guests acquire their first owner exactly once. */
export function createChatOwners(resolve?: () => Promise<ChatOwner | undefined>) {
  let binding: Binding = {};
  return {
    capture(): ChatSubmission {
      // Start a cold read at the user action, before waiting for an upload, save or queue.
      if (binding.owner || !resolve) return { binding };
      // The click's own response can arrive after a newer account has already been published.
      const initial = resolve().catch(() => {
        console.warn('Could not read the current account for chat submission');
        return undefined;
      });
      return { binding, initial };
    },
    update(user?: string, workspace?: string) {
      if (!user || !workspace) {
        if (binding.owner) binding = {};
        return;
      }
      if (binding.owner) binding = {};
      binding.owner = { user, workspace };
    },
  };
}

export function manualSubmission(original: ChatSubmission | undefined) {
  return original?.retry ? { binding: { owner: original.retry } } : original;
}

export async function chatHeaders(submission?: ChatSubmission): Promise<Record<string, string>> {
  if (!submission) return {};
  if (submission.initial) {
    const owner = await submission.initial;
    if (owner) submission.binding = { owner };
    submission.initial = undefined;
  }
  const { binding } = submission;
  if (!binding.owner) throw new Error('Could not update account');
  return {
    'x-studio-draft-state': 'owned',
    'x-studio-draft-user-id': binding.owner.user,
    'x-studio-draft-workspace-id': binding.owner.workspace,
  };
}
