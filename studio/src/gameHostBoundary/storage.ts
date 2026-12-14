export type Area = 'local' | 'session';
export type Change = { key: string | null; newValue: string | null };

function browserStorage(area: Area): Storage {
  return area === 'local' ? localStorage : sessionStorage;
}

export function readStorage(area: Area, key: string): string | null {
  return browserStorage(area).getItem(key);
}

export function writeStorage(area: Area, key: string, value: string | null): void {
  const storage = browserStorage(area);
  if (value === null) storage.removeItem(key);
  else storage.setItem(key, value);
}

export function storageKeys(area: Area, prefix: string): readonly string[] {
  const storage = browserStorage(area);
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return keys;
}

export function subscribeStorage(area: Area, listener: (change: Change) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  function receive(event: StorageEvent) {
    // Synthetic notifications may have no storageArea.
    if (event.storageArea) {
      try {
        if (event.storageArea !== browserStorage(area)) return;
      } catch {
        // Access to the storage area can be denied after subscription.
        return;
      }
    }
    listener(event);
  }
  window.addEventListener('storage', receive);
  return () => window.removeEventListener('storage', receive);
}

export function notifyStorage(area: Area, key: string): void {
  if (typeof window === 'undefined') return;
  let storageArea: Storage;
  try {
    storageArea = browserStorage(area);
  } catch {
    return;
  }
  window.dispatchEvent(new StorageEvent('storage', { key, storageArea }));
}

// Native storage is synchronous and has no pending reads or writes.
export async function hydrateStorage(_area: Area, _keys: readonly string[]): Promise<void> {}
export async function flushStorage(): Promise<void> {}
