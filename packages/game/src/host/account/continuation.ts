import { getPrivateAccountLeaveEpoch } from '../storage/swrCache.ts';

export const continuation = Symbol('continuation');

// The host publishes owner changes through its cache subscription.
export function captureContinuation() {
  const epoch = getPrivateAccountLeaveEpoch();
  const current = () => getPrivateAccountLeaveEpoch() === epoch;
  return { current, pending: undefined, ready: async () => current() };
}
