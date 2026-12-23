import { useSyncExternalStore } from 'react';

let confirmedScope: string | null = null;
let departures = 0;
const listeners = new Set<() => void>();

export function confirmAccountScope(scope: string | null) {
  if (scope === confirmedScope) return;
  // The first summary cannot tell us who loaded content before it arrived.
  if (confirmedScope !== null) departures++;
  confirmedScope = scope;
  for (const listener of listeners) listener();
}

export function resetConfirmedAccountForTest() {
  confirmedScope = null;
  departures = 0;
}

export function hasConfirmedAccount() {
  return confirmedScope !== null;
}

export function hasAccountHistory() {
  return hasConfirmedAccount() || departures > 0;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function snapshot() {
  return departures > 0 && !hasConfirmedAccount() ? null : departures;
}

export function useAccountDeparture() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
