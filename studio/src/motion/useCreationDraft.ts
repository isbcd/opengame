import { useState, useSyncExternalStore } from 'react';
import type { AssetDraft } from './AssetComposer';
import type { StudioCreation } from './CreativeWorkspace';
import { readPersistedStudioDrafts } from './authRecoveryStore';
import { subscribePrivateView } from './privateSession';
import { studioDraftStorageReady } from './studioDraftSession';
import { subscribePrivateSwrIdentity } from './swrCache';

function subscribe(listener: () => void) {
  const identity = subscribePrivateSwrIdentity(listener);
  const view = subscribePrivateView(listener);
  return () => { identity(); view(); };
}

/** An untouched placeholder is not an edit. Restore before the composer's layout effect saves it. */
export function useCreationDraft(studio: StudioCreation | undefined, cloudWeb: boolean) {
  const verified = useSyncExternalStore(subscribe, studioDraftStorageReady);
  const ready = verified && (Boolean(studio) || cloudWeb);
  const key = studio ? studio.draftKey : 'assets/create';
  const initial = (): AssetDraft => studio?.initialDraft ?? { modality: studio?.destination.scene.modality ?? 'image', prompt: '', references: [] };
  const [draft, setDraft] = useState(initial);
  const [creating, setCreating] = useState(Boolean(studio && !studio.openCreate));
  const [draftKeyState, setDraftKeyState] = useState(studio?.draftKey);
  const seeded = studio?.initialDraft && !studio.initialDraftIsTemplate;
  const [unread, setUnread] = useState(() => seeded ? null : draft);

  if (studio?.draftKey && studio.draftKey !== draftKeyState) {
    const next = initial();
    setDraftKeyState(studio.draftKey);
    setDraft(next);
    setUnread(seeded ? null : next);
  } else if (unread && ready) {
    setUnread(null);
    // Even typing and then erasing the text replaces the placeholder object.
    if (key && draft === unread && (studio || !creating)) {
      const saved = readPersistedStudioDrafts<AssetDraft>()[key];
      if (saved) {
        setDraft(saved);
        if (!studio) setCreating(true);
      }
    }
  }
  return { draft, setDraft, creating, setCreating, draftKeyState, canRemember: verified || draft !== unread, verified };
}
