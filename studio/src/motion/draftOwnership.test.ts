// @vitest-environment happy-dom
import { readStorage, writeStorage } from '../gameHostBoundary/storage';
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

it('transfers a guest send only to the first confirmed account, even when it is not consumed', () => {
  const key = 'om:sa-guest-send-draft';
  setCachedCloudDisklessMode(true);
  setPrivateSwrIdentity(null);
  writeStorage('session', key, JSON.stringify({ owner: 'guest', text: 'guest input' }));
  signIn('a');
  expect(JSON.parse(readStorage('session', key)!)).toMatchObject({ owner: 'a:w', text: 'guest input' });
  signIn('b');
  expect(readStorage('session', key)).toBeNull();
  signIn('a');
  expect(JSON.parse(readStorage('session', key)!)).toMatchObject({ owner: 'a:w', text: 'guest input' });
});

it('refuses a late media save and a stale redirect while the current owner is different', () => {
  signIn('a');
  savePersistedStudioDraft('image', { prompt: 'A' });
  const stale = readPersistedStudioDrafts().image;
  signIn('b');
  savePersistedStudioDraft('image', stale);
  expect(readPersistedStudioDrafts()).toEqual({});
  writeStorage('session', 'om:sa-guest-send-draft', JSON.stringify({ owner: 'guest', text: 'late' }));
  expect(readStorage('session', 'om:sa-guest-send-draft')).toBeNull();
  signIn('a');
  expect(readPersistedStudioDrafts().image?.prompt).toBe('A');
});

it('blocks before a queued storage notification and never promotes an unknown draft owner', () => {
  signIn('a');
  save('A');
  safeLocalStorage()!.setItem('om:swr:v1:private-scope', 'b:w');
  expect(readAuthPendingDraft()).toBeNull();
  save('late');
  signIn('b');
  expect(readAuthPendingDraft()).toBeNull();
  signIn('a');
  expect(readAuthPendingDraft()?.instruction).toBe('A');
});

it('keeps local and confirmed guest submissions available without local storage', async () => {
  const { captureDraftOwner } = await import('./studioDraftSession');
  setPrivateSwrIdentity(null);
  vi.stubGlobal('localStorage', undefined);
  try {
    expect(captureDraftOwner()()).toBe(true);
    setCachedCloudDisklessMode(true);
    expect(captureDraftOwner()()).toBe(true);
    save('guest');
    expect(readAuthPendingDraft()?.instruction).toBe('guest');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('saves edits to a restored guest draft only under the first signed-in account', () => {
  setCachedCloudDisklessMode(true);
  setPrivateSwrIdentity(null);
  savePersistedStudioDraft('image', { prompt: 'guest' });
  const restored = readPersistedStudioDrafts().image;
  signIn('a');
  savePersistedStudioDraft('image', { ...restored, prompt: 'edited' });
  expect(readPersistedStudioDrafts().image).toMatchObject({ owner: 'a:w', prompt: 'edited' });
  signIn('b');
  savePersistedStudioDraft('image', { prompt: 'B' });
  savePersistedStudioDraft('image', { ...restored, prompt: 'late' });
  expect(readPersistedStudioDrafts().image?.prompt).toBe('B');
});
