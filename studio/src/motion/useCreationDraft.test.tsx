// @vitest-environment jsdom
import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { apiUrl } from '../../../shared/api-paths';
import { studioApiFetch } from '../utils/studioApiFetch';
import { STUDIO_DRAFT_OWNER_KEY } from '../../../shared/draft-carry';
import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { resetPublicBaseCache } from '../../../shared/public-base';
import type { StudioCreation } from './CreativeWorkspace';
import { savePersistedStudioDraft, STUDIO_DRAFTS_STORAGE_KEY } from './authRecoveryStore';
import { PRIVATE_SCOPE_STORAGE_KEY } from './privateAccountStorage';
import { installPrivateSession } from './privateSession';
import { setPrivateSwrIdentity } from './swrCache';
import { useStudioDraftBoundary } from './useStudioDraftBoundary';
import { useCreationDraft } from './useCreationDraft';

it.each([
  ['design/text-to-image', 'restore', 'saved'],
  ['cinema/text-to-video', 'restore', 'saved'],
  ['sound/music', 'restore', 'saved'],
  ['assets/create', 'restore', 'saved'],
  ['design/text-to-image', 'type', 'new'],
  ['design/text-to-image', 'erase', ''],
  ['design/text-to-image', 'switch', ''],
])('resolves unread %s drafts after verification (%s)', async (key, action, expected) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.head.innerHTML = `<meta name="od-public-base" content="/studio" data-origin="${location.origin}"
    data-auth="/studio/auth-api" data-api="/studio/site-api" data-assets="/studio/assets">`;
  resetPublicBaseCache();
  const dispose = installPrivateSession(vi.fn());
  const session = safeSessionStorage()!;
  const shared = safeLocalStorage()!;
  const owner = 'one:workspace';
  const modality = key.startsWith('sound') ? 'audio' : key.startsWith('cinema') ? 'video' : 'image';
  const saved = JSON.stringify({ [key]: { modality, prompt: 'saved', references: [] } });
  session.setItem(STUDIO_DRAFT_OWNER_KEY, JSON.stringify([owner, owner, null]));
  session.setItem(STUDIO_DRAFTS_STORAGE_KEY, saved);
  const studio = key === 'assets/create' ? undefined : {
    draftKey: key, destination: { scene: { modality } },
    ...(modality === 'video' && {
      initialDraftIsTemplate: true, initialDraft: { modality, prompt: 'example', references: [] },
    }),
  } as StudioCreation;
  const root = createRoot(document.createElement('div'));
  let form!: ReturnType<typeof useCreationDraft>;
  function Form() {
    const state = useCreationDraft(studio, true);
    form = state;
    useLayoutEffect(() => {
      if (studio && state.canRemember) savePersistedStudioDraft(key, state.draft);
    });
    return null;
  }
  try {
    // A missing shared marker must not convert an unread private draft into a guest draft.
    await act(async () => root.render(<Form />));
    expect(form.draft.prompt).not.toBe('saved');
    shared.setItem(PRIVATE_SCOPE_STORAGE_KEY, owner);
    if (action === 'type' || action === 'erase') {
      act(() => form.setDraft(draft => ({ ...draft, prompt: 'new' })));
      if (action === 'erase') act(() => form.setDraft(draft => ({ ...draft, prompt: '' })));
    }
    expect(session.getItem(STUDIO_DRAFTS_STORAGE_KEY)).toBe(saved);
    act(() => { setPrivateSwrIdentity({ userId: action === 'switch' ? 'two' : 'one', workspaceId: 'workspace' }); });
    expect(form.draft.prompt).toBe(expected);
    expect(form.creating).toBe(true);
    const stored = JSON.parse(session.getItem(STUDIO_DRAFTS_STORAGE_KEY) ?? '{}');
    expect(stored[key]?.prompt ?? '').toBe(expected);
  } finally {
    act(() => root.unmount());
    setPrivateSwrIdentity(null);
    dispose();
    shared.clear();
    session.clear();
    vi.unstubAllGlobals();
  }
});

const scenes = ['design/text-to-image', 'cinema/text-to-video', 'sound/music', 'assets/create'];
const pending = scenes.flatMap(key => ['one', 'two', 'guest'].flatMap(next =>
  [true, false].map(labelled => ({ key, next, labelled }))));
it.each(pending)(
  'keeps pending $key edits only when the verified owner remains the same ($next, labelled: $labelled)', async ({ key, next, labelled }) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    document.head.innerHTML = `<meta name="od-public-base" content="/studio" data-origin="${location.origin}"
      data-auth="/studio/auth-api" data-api="/studio/site-api" data-assets="/studio/assets">`;
    resetPublicBaseCache();
    const reply = (id: string) => Response.json({ authenticated: true, user: { id }, activeWorkspaceId: 'ws' },
      { headers: { 'X-Studio-Owner': id } });
    const network = vi.fn();
    if (labelled) network.mockResolvedValueOnce(reply('one'));
    else safeSessionStorage()!.setItem(STUDIO_DRAFT_OWNER_KEY, JSON.stringify(['one:ws', 'one:ws', null]));
    vi.stubGlobal('fetch', network.mockResolvedValueOnce(next === 'guest' ? Response.json({ authenticated: false }) : reply(next)));
    const dispose = installPrivateSession(({ account }) => setPrivateSwrIdentity(account
      ? { userId: account.user?.id, workspaceId: account.activeWorkspaceId } : null));
    const library = key === 'assets/create';
    const root = createRoot(document.createElement('div'));
    let form!: ReturnType<typeof useCreationDraft>;
    function Composer({ seed }: { seed?: ReturnType<typeof useCreationDraft>['draft'] }) {
      const studio = library ? undefined : {
        draftKey: key, initialDraft: seed, destination: { scene: { modality: key.startsWith('sound') ? 'audio' : key.startsWith('cinema') ? 'video' : 'image' } },
      } as StudioCreation;
      const state = useCreationDraft(studio, true);
      form = state;
      useLayoutEffect(() => {
        if (!library && state.canRemember) {
          drafts.current.set(key, state.draft);
          if (state.verified) savePersistedStudioDraft(key, state.draft);
        }
      });
      return null;
    }
    let drafts!: ReturnType<typeof useStudioDraftBoundary>['studioDrafts'];
    function Workspace() {
      const boundary = useStudioDraftBoundary();
      drafts = boundary.studioDrafts;
      return <Composer key={library ? boundary.assetLibraryEpoch : boundary.studioVisit} seed={drafts.current.get(key)} />;
    }
    try {
      if (labelled) await studioApiFetch(apiUrl('projects'));
      await act(async () => root.render(<Workspace />));
      act(() => {
        form.setCreating(true);
        form.setDraft(value => ({ ...value, prompt: 'pending' }));
      });
      expect(form.draft.prompt).toBe('pending');
      await act(async () => { await studioApiFetch(apiUrl('account/summary')); });
      expect(form.draft.prompt).toBe(next === 'one' ? 'pending' : '');
      if (next !== 'one') {
        expect(drafts.current.get(key)?.prompt).not.toBe('pending');
        expect(safeSessionStorage()!.getItem(STUDIO_DRAFTS_STORAGE_KEY) ?? '').not.toContain('pending');
      }
    } finally {
      await act(async () => root.unmount());
      setPrivateSwrIdentity(null);
      dispose();
      safeLocalStorage()!.clear();
      safeSessionStorage()!.clear();
      vi.unstubAllGlobals();
    }
  },
);
