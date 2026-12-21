import {
  CARRY_PRIVATE_SCOPE_KEY, STUDIO_DRAFT_OWNER_KEY, STUDIO_LOGOUT_REVISION, draftCarryArea,
} from '../../../shared/draft-carry';
import { safeSessionStorage } from '../utils/safeStorage';

export function composerStorageKey(key: string, owner: string | null): string {
  return owner ? `${key}:${encodeURIComponent(owner)}` : key;
}

// Capture the old tab's evidence before Studio can bind session storage to the
// account currently loading. A new binding cannot prove who wrote old text.
export function legacyComposerMigration(storage: Storage, scope: string): (() => boolean) | null {
  try {
    const session = safeSessionStorage();
    if (!session) return null;
    const revision = storage.getItem(STUDIO_LOGOUT_REVISION);
    const owner = session.getItem(STUDIO_DRAFT_OWNER_KEY);
    const binding = JSON.stringify([scope, scope, revision]);
    if (owner !== null && owner !== binding) return null;
    const drafts = new Map<string, string>();
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key || key === CARRY_PRIVATE_SCOPE_KEY || draftCarryArea(key) !== 'localStorage') continue;
      const value = storage.getItem(key);
      if (value) drafts.set(key, value);
    }
    if (!drafts.size || (owner === null && drafts.size !== 1)) return null;
    return () => {
      let changed = false;
      for (const [key, value] of drafts) {
        try {
          const current = session.getItem(STUDIO_DRAFT_OWNER_KEY);
          if ((current !== owner && current !== binding) || storage.getItem(CARRY_PRIVATE_SCOPE_KEY) !== scope ||
              storage.getItem(STUDIO_LOGOUT_REVISION) !== revision) break;
          const target = composerStorageKey(key, scope);
          if (storage.getItem(key) !== value || storage.getItem(target) !== null) continue;
          storage.setItem(target, value);
          if (storage.getItem(target) !== value) continue;
          changed = true;
          if (storage.getItem(key) === value) storage.removeItem(key);
        } catch {
          // Keep the original when storage is full or unavailable.
          break;
        }
      }
      return changed;
    };
  } catch {
    console.warn('[studio] Skipped legacy draft migration because storage was unavailable');
    return null;
  }
}
