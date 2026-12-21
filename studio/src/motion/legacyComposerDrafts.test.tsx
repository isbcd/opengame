// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { CARRY_HOME_DRAFT_KEY as home, CARRY_CONVERSATION_DRAFT_PREFIX, CARRY_PRIVATE_SCOPE_KEY, STUDIO_DRAFT_OWNER_KEY, STUDIO_LOGOUT_REVISION } from '../../../shared/draft-carry';
import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { I18nProvider } from '../i18n/I18n';
import { HomeComposer } from './ProjectConversation';
import { setPrivateSwrIdentity } from './swrCache';
import { bindStudioStorage } from './studioDraftSession';
import { legacyComposerMigration } from './legacyComposerDrafts';

vi.mock('./WorkspaceFrame', () => ({ useWorkspaceChrome: () => ({ workspace: {} }) }));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const storage = safeLocalStorage()!;
const session = safeSessionStorage()!;
const scope = 'alice:workspace';
const conversation = CARRY_CONVERSATION_DRAFT_PREFIX + 'project';
const scoped = (key: string) => key + ':alice%3Aworkspace';

function seed() {
  storage.setItem(CARRY_PRIVATE_SCOPE_KEY, scope);
  storage.setItem(home, 'unsent home');
  storage.setItem(conversation, 'unsent message');
  session.setItem(STUDIO_DRAFT_OWNER_KEY, JSON.stringify([scope, scope, null]));
}

afterEach(() => {
  storage.clear();
  session.clear();
  vi.restoreAllMocks();
});

it('restores both composers on verification of the persisted owner after a cold reload', async () => {
  seed();
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    await act(async () => root.render(<I18nProvider initialLocale="en"><HomeComposer onClear={vi.fn()} /></I18nProvider>));
    expect(host.querySelector('textarea')!.value).toBe('');
    act(() => { setPrivateSwrIdentity({ userId: 'alice', workspaceId: 'workspace' }); });
    expect(host.querySelector('textarea')!.value).toBe('unsent home');
    expect(storage.getItem(scoped(home))).toBe('unsent home');
    expect(storage.getItem(scoped(conversation))).toBe('unsent message');
    expect(storage.getItem(home)).toBeNull();
    expect(storage.getItem(conversation)).toBeNull();
  } finally {
    act(() => root.unmount());
    setPrivateSwrIdentity(null);
  }
});

it('rejects even a single legacy entry without proof of the tab owner', () => {
  seed();
  session.clear();
  expect(legacyComposerMigration(storage, scope)).toBeNull();
  storage.removeItem(home);
  expect(legacyComposerMigration(storage, scope)).toBeNull();
  expect(storage.getItem(scoped(conversation))).toBeNull();
  expect(storage.getItem(conversation)).toBe('unsent message');
});

it.each(['account', 'revision', 'tab', 'missing scope'])('rejects conflicting evidence on %s change', reason => {
  seed();
  const migrate = legacyComposerMigration(storage, scope)!;
  if (reason === 'account') storage.setItem(CARRY_PRIVATE_SCOPE_KEY, 'bob:workspace');
  if (reason === 'revision') storage.setItem(STUDIO_LOGOUT_REVISION, 'later');
  if (reason === 'tab') session.setItem(STUDIO_DRAFT_OWNER_KEY, 'another owner');
  if (reason === 'missing scope') storage.removeItem(CARRY_PRIVATE_SCOPE_KEY);
  expect(migrate()).toBe(false);
  expect(storage.getItem(scoped(home))).toBeNull();
  expect(storage.getItem(scoped(conversation))).toBeNull();
});

it('preserves newer scoped drafts and edits made while verification was pending', () => {
  seed();
  const migrate = legacyComposerMigration(storage, scope)!;
  storage.setItem(scoped(home), 'newer');
  storage.setItem(conversation, 'changed');
  expect(migrate()).toBe(false);
  expect(storage.getItem(scoped(home))).toBe('newer');
  expect(storage.getItem(conversation)).toBe('changed');
});

it('retains the original on a failed write', () => {
  seed();
  const migrate = legacyComposerMigration(storage, scope)!;
  vi.spyOn(storage, 'setItem').mockImplementationOnce(() => { throw new Error('quota'); });
  expect(migrate()).toBe(false);
  expect(storage.getItem(home)).toBe('unsent home');
});

it('never assigns a lone legacy draft against an existing owner marker', () => {
  seed();
  storage.removeItem(conversation);
  session.setItem(STUDIO_DRAFT_OWNER_KEY, JSON.stringify(['bob:workspace', 'bob:workspace', null]));
  expect(legacyComposerMigration(storage, scope)).toBeNull();
  expect(storage.getItem(home)).toBe('unsent home');
  expect(storage.getItem(scoped(home))).toBeNull();
});

it('does not turn an unknown owner into legacy evidence after binding and reloading', () => {
  seed();
  session.clear();
  bindStudioStorage(session, storage, scope);
  expect(legacyComposerMigration(storage, scope)).toBeNull();
  expect(storage.getItem(scoped(home))).toBeNull();
});

it('replays migration without overwriting later edits or resurrecting deleted drafts', () => {
  seed();
  const migrate = legacyComposerMigration(storage, scope)!;
  expect(migrate()).toBe(true);
  storage.setItem(scoped(home), 'edited');
  storage.removeItem(scoped(conversation));
  expect(migrate()).toBe(false);
  expect(legacyComposerMigration(storage, scope)).toBeNull();
  expect(storage.getItem(scoped(home))).toBe('edited');
  expect(storage.getItem(scoped(conversation))).toBeNull();
});
