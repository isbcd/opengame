import type { SessionAccount } from '@opendesignai/contracts';
import type { AccountSummary } from '../../../../../shared/provider-directory.ts';
import type { GameHost, Off } from '../types.ts';
import { createSignIn } from './signIn.ts';
import { createBilling } from '../billing/summary.ts';

type Problem = 'billing' | 'sign-in';
type AccountHost = Pick<GameHost, 'session' | 'billing' | 'chrome' | 'basePath' | 'signal'> & {
  onUnavailable: (problem: Problem) => void;
};

function ownerOf(account: SessionAccount) {
  if (account.state !== 'signed-in' || !account.user?.id) return null;
  return JSON.stringify([account.user.id, account.workspace?.id ?? null]);
}

function normalize(account: SessionAccount): SessionAccount {
  if (ownerOf(account)) return account;
  if (account.state === 'signed-out' || account.state === 'reauth-required') return { state: account.state };
  return { state: 'unavailable' };
}

export async function createGameAccount(host: AccountHost) {
  const { signal, basePath, session } = host;
  signal.throwIfAborted();
  let account: SessionAccount = { state: 'unavailable' };
  let snapshot: AccountSummary = { state: 'unavailable', consoleUrl: basePath };
  let epoch = 0;
  let revision = 0;
  let lifetime = new AbortController();
  const listeners = new Set<() => void>();
  const notifications = new Set<() => void>();
  const views = new Set<() => void>();
  const unavailable = (problem: Problem) => {
    if (!signal.aborted) host.onUnavailable(problem);
  };
  const billing = createBilling(host, publish, () => unavailable('billing'));
  const signIn = createSignIn(host, {
    changed() { revision++; publish(); },
    confirm: next => apply(next, false, true),
    unavailable: () => unavailable('sign-in'),
  });

  function subscribeTo(set: Set<() => void>, listener: () => void): Off {
    signal.throwIfAborted();
    set.add(listener);
    return () => { set.delete(listener); };
  }

  function publish(switched = false) {
    const { plan, balance, quota, available } = billing.read();
    const signedIn = account.state === 'signed-in';
    const signInEntryId = signIn.entryId();
    snapshot = {
      state: signInEntryId && !signedIn ? 'authorizing' : account.state,
      consoleUrl: basePath,
      ...(signInEntryId && { signInEntryId }),
      ...(signedIn && {
        user: { name: account.user?.name, email: account.user?.email },
        billingUnavailable: !available,
        plan, balance,
        quota: quota && { kind: quota.window, remainingPercent: quota.remainingPercent, resetsAt: quota.resetsAt },
      }),
    };
    // Invalidate private stores before a view or a replay callback reads the new owner.
    if (switched) listeners.forEach(listener => listener());
    views.forEach(listener => listener());
  }

  function notify() {
    notifications.forEach(listener => listener());
  }

  async function apply(next: SessionAccount, forceBilling: boolean, event = false) {
    // A fast account event can race the shell's permission to start. Do not publish
    // or replay guest work until the shell has accepted this particular request.
    if (ownerOf(next) && !ownerOf(account) && signIn.deferConfirmation(next)) return;
    const previous = account;
    account = normalize(next);
    const switched = ownerOf(previous) !== ownerOf(account) || previous.state !== account.state;
    if (switched) {
      // A guest signing in continues the same handoff. Leaving an authenticated scope
      // must release its retained cards, even if the conversation is currently hidden.
      if (ownerOf(previous)) {
        lifetime.abort();
        lifetime = new AbortController();
      }
      epoch++;
      billing.reset(account.state === 'signed-in');
    }
    const completed = account.state === 'signed-in' || event ? signIn.takeAttempt() : undefined;
    publish(switched);
    if (switched || event) notify();
    const current = epoch;
    if (completed) {
      await signIn.clearIntent(completed.intent);
      if (signal.aborted || current !== epoch) return;
      if (account.state === 'signed-in') await completed.onAuthSuccess?.();
      else completed.onAuthCancel?.();
    }
    if (!signal.aborted && current === epoch && account.state === 'signed-in' && (switched || forceBilling)) {
      await billing.refresh(forceBilling);
    }
  }

  async function refresh(forceBilling = false) {
    signal.throwIfAborted();
    const stamp = ++revision;
    const current = epoch;
    const result = await session.getAccount({ refresh: forceBilling });
    signal.throwIfAborted();
    if (stamp === revision) {
      const applying = apply(result.ok ? result.data : { state: 'unavailable' }, forceBilling);
      const appliedEpoch = epoch;
      await applying;
      if (epoch !== appliedEpoch) throw new Error('Game account changed');
    } else if (current !== epoch) {
      throw new Error('Game account changed');
    }
    signal.throwIfAborted();
    return snapshot;
  }

  const off = session.on('accountChanged', next => {
    if (signal.aborted) return;
    revision++;
    void apply(next, false, true).catch(() => unavailable('sign-in'));
  });
  function dispose() {
    signal.removeEventListener('abort', dispose);
    off();
    lifetime.abort();
    signIn.takeAttempt();
    billing.reset(false);
    account = { state: 'unavailable' };
    snapshot = { state: 'unavailable', consoleUrl: basePath };
    listeners.clear();
    views.clear();
    notifications.clear();
  }
  signal.addEventListener('abort', dispose, { once: true });

  try {
    const initial = ++revision;
    const result = await session.getAccount();
    signal.throwIfAborted();
    if (initial === revision) await apply(result.ok ? result.data : { state: 'unavailable' }, false);
    signal.throwIfAborted();
  } catch (error) {
    if (!signal.aborted) dispose();
    throw error;
  }

  return {
    owner: () => ownerOf(account),
    diskless: () => true,
    subscribe: (listener: () => void) => subscribeTo(listeners, listener),
    subscribeView: (listener: () => void) => subscribeTo(views, listener),
    subscribeNotifications: (listener: () => void) => subscribeTo(notifications, listener),
    read: () => snapshot,
    epoch: () => epoch,
    lifetime: () => lifetime.signal,
    invalidate() {
      revision++;
      return apply({ state: 'reauth-required' }, false);
    },
    billing, refresh, login: signIn.login, cancel: signIn.cancel, notify, unavailable,
  } satisfies GameHost['account'] & Record<string, unknown>;
}

export type GameAccount = Awaited<ReturnType<typeof createGameAccount>>;
