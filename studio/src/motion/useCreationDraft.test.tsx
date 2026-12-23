// @vitest-environment jsdom
import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { STUDIO_DRAFT_OWNER_KEY } from '../../../shared/draft-carry';
import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { resetPublicBaseCache } from '../../../shared/public-base';
import type { StudioCreation } from './CreativeWorkspace';
import { savePersistedStudioDraft, STUDIO_DRAFTS_STORAGE_KEY } from './authRecoveryStore';
import { PRIVATE_SCOPE_STORAGE_KEY } from './privateAccountStorage';
import { installPrivateSession } from './privateSession';
import { setPrivateSwrIdentity } from './swrCache';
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
