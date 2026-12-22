import { useSyncExternalStore } from 'react';
import { getCachedCloudDisklessMode, isKnownCloudGuest } from '../utils/cloudRuntime';
import { CARRY_GUEST_SEND_DRAFT_KEY, CARRY_PENDING_DRAFT_KEY, CARRY_STUDIO_DRAFTS_KEY, STUDIO_DRAFT_OWNER_KEY as ownerKey } from '../../../shared/draft-carry';
import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { PRIVATE_SCOPE_STORAGE_KEY, STUDIO_LOGOUT_REVISION } from './privateAccountStorage';
import { getPrivateStorageEpoch, getPrivateSwrIdentity, subscribePrivateSwrIdentity, subscribePrivateStorageInvalidation, verifiedDraftIdentity } from './swrCache';

export const STUDIO_DRAFTS_STORAGE_KEY = CARRY_STUDIO_DRAFTS_KEY;
export const GUEST_STUDIO_AUTOSUBMIT_KEY = 'om:guest-studio-autosubmit';
export function draftOwner(): string | undefined {
  try {
    const scope = getPrivateSwrIdentity(), shared = safeLocalStorage();
    if (shared && shared.getItem(PRIVATE_SCOPE_STORAGE_KEY) !== scope) return;
    if (scope) return verifiedDraftIdentity === scope ? scope : undefined;
    if (!getCachedCloudDisklessMode()) return 'local';
    return verifiedDraftIdentity === null || isKnownCloudGuest() ? 'guest' : undefined;
  } catch { return undefined; } // fail-open: keep the page usable with private drafts disabled.
}
export function composerKey(key: string, owner = draftOwner()) {
  return owner === 'local' ? key : `om:draft:${owner}:${key}`;
}
export function useDraftOwner() {
  return useSyncExternalStore(subscribePrivateSwrIdentity, draftOwner, () => undefined);
}
export function captureDraftOwner() {
  const owner = draftOwner(), epoch = getPrivateStorageEpoch();
  return () => !!owner && draftOwner() === owner && epoch === getPrivateStorageEpoch();
}
const listeners = new Set<() => void>();

export function subscribeStudioDraftReset(listener: () => void, onDeparture: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    // Login may have completed since this workspace mounted.
    const owner = getPrivateSwrIdentity();
    if (!owner || listeners.size) return;
    // A synchronous replacement (including Strict Mode) is still the same workspace.
    queueMicrotask(() => {
      if (!listeners.size && getPrivateSwrIdentity() === owner) onDeparture();
    });
  };
}

function removeStoredValue(storage: Storage, key: string) {
  try {
    storage.removeItem(key);
  } catch {
    // A failed removal must not leave readable content under the next owner.
    storage.setItem(key, '');
  }
}

export function revokeStudioIntent(storage: Storage) {
  removeStoredValue(storage, GUEST_STUDIO_AUTOSUBMIT_KEY);
}

const sessionKeys = [CARRY_STUDIO_DRAFTS_KEY, CARRY_PENDING_DRAFT_KEY, CARRY_GUEST_SEND_DRAFT_KEY];
function archiveSession(storage: Storage) {
  const owner = JSON.parse(storage.getItem(ownerKey) || 'null')?.[0];
  for (const key of sessionKeys) {
    const raw = storage.getItem(key);
    if (!raw) continue;
    const previous = key === CARRY_STUDIO_DRAFTS_KEY ? owner : JSON.parse(raw)?.owner;
    storage.setItem(key + ':' + (previous || 'legacy'), raw);
    removeStoredValue(storage, key);
  }
  revokeStudioIntent(storage);
  removeStoredValue(storage, ownerKey);
}

/** Also check ownership on cold loads, when the previous document missed storage events. */
export function studioSessionStorage(): Storage | null {
  const storage = safeSessionStorage();
  if (!storage || !draftOwner()) return null;
  const shared = safeLocalStorage();
  const scope = getPrivateSwrIdentity();
  bindStudioStorage(storage, shared, scope);
  return storage;
}

/** Only an explicitly marked guest session may pass through first sign-in. */
function bindStudioStorage(storage: Storage, shared: Storage | null, scope: string | null) {
  const revision = shared?.getItem(STUDIO_LOGOUT_REVISION);
  const guest = JSON.stringify([null, null, revision]);
  const binding = JSON.stringify([scope, shared?.getItem(PRIVATE_SCOPE_STORAGE_KEY), revision]);
  const owner = storage.getItem(ownerKey);
  if (owner === binding) return;
  if (owner !== guest && (owner || storage.getItem(STUDIO_DRAFTS_STORAGE_KEY))) archiveSession(storage);
  if (scope && JSON.parse(owner || 'null')?.[0] !== scope) {
    for (const key of sessionKeys) {
      const raw = storage.getItem(key + ':' + scope);
      if (!raw || storage.getItem(key)) continue;
      storage.setItem(key, raw);
      storage.removeItem(key + ':' + scope);
    }
  }
  if ((!owner || owner === guest) && scope) {
    const items = storage.getItem(CARRY_STUDIO_DRAFTS_KEY);
    if (items) {
      const drafts = JSON.parse(items);
      for (const draft of Object.values<{ owner?: string }>(drafts)) if (draft?.owner === 'guest') draft.owner = scope;
      storage.setItem(CARRY_STUDIO_DRAFTS_KEY, JSON.stringify(drafts));
    }
    for (const key of [CARRY_PENDING_DRAFT_KEY, CARRY_GUEST_SEND_DRAFT_KEY, GUEST_STUDIO_AUTOSUBMIT_KEY]) {
      const item = JSON.parse(storage.getItem(key) || 'null');
      if (item?.owner === 'guest') storage.setItem(key, JSON.stringify({ ...item, owner: scope }));
    }
  }
  storage.setItem(ownerKey, binding);
}

function retireStudioDrafts() {
  try {
    const storage = safeSessionStorage();
    if (storage) archiveSession(storage);
  } finally {
    for (const listener of listeners) listener();
  }
}

// Session storage outlives the workspace and must be retired even with no React subscribers.
subscribePrivateStorageInvalidation(leavingAccount => {
  if (leavingAccount) retireStudioDrafts();
  else studioSessionStorage(); // Adopt a guest's draft on first sign-in.
});

if (typeof window !== 'undefined') {
  window.addEventListener('storage', event => {
    if (event.key !== PRIVATE_SCOPE_STORAGE_KEY) return;
    if (event.storageArea && event.storageArea !== safeLocalStorage()) return;
    // Even if the final scope is unchanged, consent cannot span a queued logout or A → B → A.
    const scope = getPrivateSwrIdentity();
    if (scope && event.newValue !== scope && (!event.oldValue || event.oldValue === scope)) retireStudioDrafts();
  });
}
