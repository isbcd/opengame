import { useSyncExternalStore } from 'react';

let confirmedScope: string | null | undefined;
let departures = 0;
const listeners = new Set<() => void>();

export function confirmAccountScope(scope: string | null) {
  if (scope === confirmedScope) return;
  // The initial signed-in summary must not remount a draft. A verified
  // guest, even before initial hydration, cannot keep private content.
  if (hasConfirmedAccount()) departures++;
  confirmedScope = scope;
  for (const listener of listeners) listener();
}

export function resetConfirmedAccountForTest() {
  confirmedScope = undefined;
  departures = 0;
}

export function hasConfirmedAccount() {
  return confirmedScope != null;
}

export function hasAccountHistory() {
  return confirmedScope !== undefined;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function snapshot() {
  return confirmedScope === null ? null : departures;
}

export function useAccountDeparture() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
