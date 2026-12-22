// @vitest-environment happy-dom
import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { afterEach, expect, it, vi } from 'vitest';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { AUTH_PENDING_DRAFT_KEY, readAuthPendingDraft, readPersistedStudioDrafts, saveAuthPendingDraft, savePersistedStudioDraft } from './authRecoveryStore';
import { setPrivateSwrIdentity } from './swrCache';

const signIn = (userId: string) => setPrivateSwrIdentity({ userId, workspaceId: 'w' });
const save = (instruction: string) => saveAuthPendingDraft({ action: 'create_project', instruction, idempotencyKey: 'same-key' });

afterEach(() => {
  setPrivateSwrIdentity(null);
  safeLocalStorage()!.clear();
  safeSessionStorage()!.clear();
  setCachedCloudDisklessMode(false);
});

it('blocks a matching stored scope until this document confirms it', async () => {
  signIn('a');
  save('private');
  vi.resetModules();
  const runtime = await import('../utils/cloudRuntime');
  runtime.setCachedCloudDisklessMode(true);
  const store = await import('./authRecoveryStore');
  expect(store.readAuthPendingDraft()).toBeNull();
  store.saveAuthPendingDraft({ action: 'create_project', instruction: 'late' });
  (await import('./swrCache')).setPrivateSwrIdentity({ userId: 'a', workspaceId: 'w' });
  expect(store.readAuthPendingDraft()?.instruction).toBe('private');
});

it('keeps separate drafts through a switch back even with identical request keys', () => {
  for (const id of ['a', 'b']) {
    signIn(id);
    expect(readAuthPendingDraft()).toBeNull();
    save(id);
    savePersistedStudioDraft('image', { prompt: id });
  }
  for (const id of ['a', 'b']) {
    signIn(id);
    expect(readAuthPendingDraft()?.instruction).toBe(id);
    expect(readPersistedStudioDrafts().image?.prompt).toBe(id);
  }
});

it('does not label a legacy draft as guest or adopt it during login', () => {
  const legacy = JSON.stringify({ action: 'create_brief', autoResume: true, instruction: 'old', savedAt: Date.now(), returnTo: '/', idempotencyKey: 'legacy' });
  safeSessionStorage()!.setItem(AUTH_PENDING_DRAFT_KEY, legacy);
  expect(readAuthPendingDraft()).toBeNull();
  signIn('a');
  expect(readAuthPendingDraft()).toBeNull();
  expect(safeSessionStorage()!.getItem(AUTH_PENDING_DRAFT_KEY)).toBe(legacy);
});
