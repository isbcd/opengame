import { CARRY_STUDIO_DRAFTS_KEY } from '../../../shared/draft-carry';
import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { PRIVATE_SCOPE_STORAGE_KEY, STUDIO_LOGOUT_REVISION } from './privateAccountStorage';
import { getPrivateSwrIdentity, subscribePrivateStorageInvalidation } from './swrCache';

export const STUDIO_DRAFTS_STORAGE_KEY = CARRY_STUDIO_DRAFTS_KEY;
export const GUEST_STUDIO_AUTOSUBMIT_KEY = 'om:guest-studio-autosubmit';
const ownerKey = 'om:studio-draft-owner';
const listeners = new Set<() => void>();

export function subscribeStudioDraftReset(listener: () => void, onDeparture: () => void) {
  const owner = getPrivateSwrIdentity();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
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

function discardSession(storage: Storage) {
  revokeStudioIntent(storage);
  removeStoredValue(storage, STUDIO_DRAFTS_STORAGE_KEY);
  removeStoredValue(storage, ownerKey);
}

/** Also check ownership on cold loads, when the previous document missed storage events. */
export function studioSessionStorage(): Storage | null {
  const storage = safeSessionStorage();
  if (!storage) return null;
  const shared = safeLocalStorage();
  const scope = getPrivateSwrIdentity();
  const sharedScope = shared?.getItem(PRIVATE_SCOPE_STORAGE_KEY);
  if (sharedScope && sharedScope !== scope) return null;
  const binding = scope && JSON.stringify([scope, sharedScope, shared?.getItem(STUDIO_LOGOUT_REVISION)]);
  const owner = storage.getItem(ownerKey);
  if (owner && owner !== binding) discardSession(storage);
  if (binding && owner !== binding) storage.setItem(ownerKey, binding);
  return storage;
}

function retireStudioDrafts() {
  try {
    const storage = safeSessionStorage();
    if (storage) discardSession(storage);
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
    // A queued logout can arrive after the same account has already signed back in.
    // The cache reconciles the final scope, but draft consent cannot span that logout.
    const scope = getPrivateSwrIdentity();
    if (scope && !event.newValue && (!event.oldValue || event.oldValue === scope)) retireStudioDrafts();
  });
}
