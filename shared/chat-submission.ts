export type ChatOwner = { user: string; workspace: string };
type Binding = { owner?: ChatOwner; resolve?: () => Promise<ChatOwner | undefined> };

export type ChatSubmission = {
  binding: Binding;
  /** Offered only by a conflict shown to the user. Automatic continuations keep the original binding. */
  retry?: ChatOwner;
};

/** One binding per verified session scope. Cold starts and guests acquire their first owner exactly once. */
export function createChatOwners(resolve?: Binding['resolve']) {
  let binding: Binding = { resolve };
  return {
    capture: (): ChatSubmission => ({ binding }),
    update(user?: string, workspace?: string) {
      if (!user || !workspace) {
        if (binding.owner) binding = { resolve };
        return;
      }
      if (binding.owner) binding = { resolve };
      binding.owner = { user, workspace };
    },
  };
}

export function manualSubmission(original: ChatSubmission | undefined) {
  return original?.retry ? { binding: { owner: original.retry } } : original;
}

export async function chatHeaders(submission?: ChatSubmission): Promise<Record<string, string>> {
  if (!submission) return {};
  const { binding } = submission;
  if (!binding.owner && binding.resolve) {
    const owner = await binding.resolve();
    binding.owner ??= owner;
  }
  if (!binding.owner) throw new Error('Could not update account');
  return {
    'x-studio-draft-state': 'owned',
    'x-studio-draft-user-id': binding.owner.user,
    'x-studio-draft-workspace-id': binding.owner.workspace,
  };
}
