import { useSyncExternalStore } from 'react';
import { getPrivateStorageEpoch, getPrivateSwrIdentity, isCurrentPrivateStorageEpoch } from './swrCache';

let confirmedScope: string | null | undefined;
// A private route can render before the first summary. Remember its first
// shared owner even if a sibling overwrites storage before our read settles.
let provisionalScope: string | null = null;
let awaitingOwner = false;
let departures = 0;
const listeners = new Set<() => void>();

export function observePrivateScope() {
  if (confirmedScope !== undefined || awaitingOwner) return;
  const scope = getPrivateSwrIdentity();
  if (scope && provisionalScope && scope !== provisionalScope) retireUnverifiedView();
  else provisionalScope ??= scope;
}

export function retireUnverifiedView() {
  if (confirmedScope !== undefined || awaitingOwner) return;
  awaitingOwner = true;
  departures++;
  for (const listener of listeners) listener();
}

export function confirmAccountScope(scope: string | null) {
  if (scope === confirmedScope) return;
  const owner = confirmedScope ?? provisionalScope;
  if (!awaitingOwner && (scope === null || (owner && owner !== scope))) departures++;
  confirmedScope = scope;
  provisionalScope = null;
  awaitingOwner = false;
  for (const listener of listeners) listener();
}

// Guard effects outside React (such as opening an imported project) even
// between a storage write and delivery of its event or the next React commit.
export function capturePrivateView() {
  const generation = departures;
  const epoch = getPrivateSwrIdentity() ? getPrivateStorageEpoch() : null;
  return () => snapshot() === generation && (epoch === null || isCurrentPrivateStorageEpoch(epoch));
}

export function resetConfirmedAccountForTest() {
  confirmedScope = undefined;
  provisionalScope = null;
  awaitingOwner = false;
  departures = 0;
}

export function hasConfirmedAccount() {
  return confirmedScope != null;
}

export function hasAccountHistory() {
  return confirmedScope !== undefined || provisionalScope !== null || awaitingOwner;
}

function subscribe(listener: () => void) {
  observePrivateScope();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function snapshot() {
  return confirmedScope === null || awaitingOwner ? null : departures;
}

export function useAccountDeparture() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
