import type { CloudAccountSummary } from './cloudAccountTypes';
import { getPrivateAccountLeaveEpoch, getPrivateStorageEpoch, getPrivateSwrIdentity, isCurrentPrivateStorageEpoch } from './swrCache';

// A console broadcast precedes the Studio summary. Wait for its verdict, including
// when another notice supersedes the first read, without treating focus as logout.
let checking: { promise: Promise<void>; finish: () => void } | undefined;
let unavailable = false;
export function beginAccountCheck() {
  if (checking) return;
  let finish!: () => void;
  const promise = new Promise<void>(resolve => { finish = resolve; });
  checking = { promise, finish };
}

export function finishAccountCheck(verified: boolean) {
  if (!checking && !verified) return;
  unavailable = !verified;
  checking?.finish();
  checking = undefined;
}

export function captureContinuation(account?: CloudAccountSummary | null) {
  const epoch = getPrivateAccountLeaveEpoch();
  // The local connector exposes email instead of Studio IDs.
  let user = account?.state === 'signed-in' ? account.userId ?? account.user?.email : undefined;
  let workspace = account?.activeWorkspace?.id;
  const current = (summary?: CloudAccountSummary | null) => {
    if (epoch !== getPrivateAccountLeaveEpoch() || unavailable || checking) return false;
    // Also catch a shared scope write before this tab receives its storage event.
    if (getPrivateSwrIdentity() && !isCurrentPrivateStorageEpoch(getPrivateStorageEpoch())) return false;
    if (summary?.state === 'signed-in') {
      const next = summary.userId ?? summary.user?.email;
      if (user && next && user !== next) return false;
      if (workspace && summary.activeWorkspace && workspace !== summary.activeWorkspace.id) return false;
      user ??= next;
      workspace ??= summary.activeWorkspace?.id;
    }
    return true;
  };
  return {
    current,
    get pending() { return checking?.promise; },
    async ready(summary?: CloudAccountSummary | null) {
      while (checking) await checking.promise;
      return current(summary);
    },
  };
}

export type Continuation = ReturnType<typeof captureContinuation>;
// Only the originating Studio actions opt in. Object spreads preserve this key
// through the handoff queue, while serialization never includes it.
export const continuation = Symbol('continuation');
