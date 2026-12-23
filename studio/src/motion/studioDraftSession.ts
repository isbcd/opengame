import { CARRY_STUDIO_DRAFTS_KEY, STUDIO_DRAFT_OWNER_KEY as ownerKey } from '../../../shared/draft-carry';
import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { isInitialGuestPage, privateSessionEnabled, readPrivateView, subscribePrivateView } from './privateSession';
import { PRIVATE_SCOPE_STORAGE_KEY, STUDIO_LOGOUT_REVISION } from './privateAccountStorage';
import { getPrivateSwrIdentity, subscribePrivateStorageInvalidation } from './swrCache';

export const STUDIO_DRAFTS_STORAGE_KEY = CARRY_STUDIO_DRAFTS_KEY;
export const GUEST_STUDIO_AUTOSUBMIT_KEY = 'om:guest-studio-autosubmit';
const listeners = new Set<() => void>();
let assetLibraryEpoch = 0;

// The view may change before the cache gets its first account. Both events must
// retire pending edits synchronously with storage, before any layout effect saves.
export const readStudioDraftEpoch = () => assetLibraryEpoch + readPrivateView().revision;

export function subscribeStudioDraftReset(listener: () => void, onDeparture: () => void) {
  listeners.add(listener);
  const unsubscribe = subscribePrivateView(listener);
  return () => {
    unsubscribe();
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

function discardSession(storage: Storage) {
  revokeStudioIntent(storage);
  removeStoredValue(storage, STUDIO_DRAFTS_STORAGE_KEY);
  removeStoredValue(storage, ownerKey);
}

export function studioDraftStorageReady(): boolean {
  if (!privateSessionEnabled() || getPrivateSwrIdentity() || readPrivateView().guest) return true;
  // Guest pages can skip the summary. Only allow a new or explicitly guest-bound
  // draft there, never rebind an unread private draft based on a page hint.
  if (!isInitialGuestPage()) return false;
  try {
    const storage = safeSessionStorage();
    const owner = storage?.getItem(ownerKey);
    return !owner ? !storage?.getItem(STUDIO_DRAFTS_STORAGE_KEY)
      : owner === JSON.stringify([null, null, safeLocalStorage()?.getItem(STUDIO_LOGOUT_REVISION)]);
  } catch {
    // fail-open: allow the editor to work in memory without access to unverified storage.
    return false;
  }
}

/** Also check ownership on cold loads, when the previous document missed storage events. */
export function studioSessionStorage(): Storage | null {
  if (!studioDraftStorageReady()) return null;
  const storage = safeSessionStorage();
  if (!storage) return null;
  const shared = safeLocalStorage();
  const scope = getPrivateSwrIdentity();
  const sharedScope = shared?.getItem(PRIVATE_SCOPE_STORAGE_KEY);
  if (sharedScope && sharedScope !== scope) return null;
  bindStudioStorage(storage, shared, scope);
  return storage;
}

function draftBinding(storage: Storage, shared: Storage | null, scope: string | null) {
  const revision = shared?.getItem(STUDIO_LOGOUT_REVISION);
  const binding = JSON.stringify([scope, shared?.getItem(PRIVATE_SCOPE_STORAGE_KEY), revision]);
  const owner = storage.getItem(ownerKey);
  const guest = JSON.stringify([null, null, revision]);
  return { binding, owner, discard: owner !== binding && owner !== guest };
}

/** Only an explicitly marked guest session may pass through first sign-in. */
export function bindStudioStorage(storage: Storage, shared: Storage | null, scope: string | null) {
  const { binding, owner, discard } = draftBinding(storage, shared, scope);
  if (owner === binding) return;
  if (discard) discardSession(storage);
  storage.setItem(ownerKey, binding);
}

function retireStudioDrafts() {
  try {
    const storage = safeSessionStorage();
    if (storage) discardSession(storage);
  } finally {
    assetLibraryEpoch++;
    for (const listener of listeners) listener();
  }
}

// Before any labelled payload, a pending edit can still belong to the tab's
// existing private draft. Compare that binding only after the server has spoken.
function reconcileDraftOwner(scope: string | null) {
  const storage = safeSessionStorage();
  if (!storage) return;
  const { owner, discard } = draftBinding(storage, safeLocalStorage(), scope);
  if (owner && discard) retireStudioDrafts();
}

// Session storage outlives the workspace and must be retired even with no React subscribers.
subscribePrivateStorageInvalidation(leavingAccount => {
  if (leavingAccount) return retireStudioDrafts();
  if (privateSessionEnabled()) reconcileDraftOwner(getPrivateSwrIdentity());
  studioSessionStorage(); // Adopt a guest's draft on first sign-in.
});

subscribePrivateView(() => {
  if (readPrivateView().guest && !getPrivateSwrIdentity()) reconcileDraftOwner(null);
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
