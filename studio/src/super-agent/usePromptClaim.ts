import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { generateId } from '../utils/generateId';
import {
  getPrivateAccountLeaveEpoch, getPrivateStorageEpoch, getPrivateSwrIdentity,
  isCurrentPrivateStorageEpoch, subscribePrivateStorageInvalidation,
} from '../motion/swrCache';
import { consumeSuperAgentHandoffEntry } from '../motion/superAgentHandoff';
import { discardGuestSendDraft } from '../utils/guestSendDraftSession';
import { claimPromptLink, type PromptDraft } from './promptDraft';
import type { SuperAgentDraftSeed } from './optimisticHandoff';
import { openPendingPromptLink, type PendingPromptEdits } from './pendingPromptLink';

type PendingPrompt = NonNullable<ReturnType<typeof openPendingPromptLink>>;
type LinkedSeed = Pick<SuperAgentDraftSeed, 'text' | 'mode' | 'designModule'>;
type Visit = {
  visitId: string;
  epoch: number;
  storageEpoch: number;
  owner: string | null;
  controller: AbortController;
  retire?: () => void;
};
type Claim =
  | { phase: 'cancelled' }
  | (Visit & { phase: 'pending'; entry?: PendingPrompt; model?: string })
  | (Visit & { phase: 'claimed'; draft: PromptDraft; link?: LinkedSeed });

function ownsVisit(visit: Visit) {
  return visit.epoch === getPrivateAccountLeaveEpoch()
    && (visit.owner === null || (visit.owner === getPrivateSwrIdentity() && isCurrentPrivateStorageEpoch(visit.storageEpoch)));
}

// Keep the live transition synchronous. A storage notification can arrive between
// a render and its effects, or before a queued digest or lock callback resumes.
export function usePromptClaim(active: boolean, homeVisit: number | undefined, route: string | null, mode: string | null) {
  const live = useRef<Claim>({ phase: 'cancelled' });
  const [claimed, setClaimed] = useState<Extract<Claim, { phase: 'claimed' }> | null>(null);

  const cancel = useCallback(() => {
    const visit = live.current;
    if (visit.phase === 'cancelled') return;
    live.current = { phase: 'cancelled' };
    visit.controller.abort();
    if (visit.phase === 'pending') visit.retire?.();
    else discardGuestSendDraft();
    setClaimed(null);
  }, []);

  useLayoutEffect(() => {
    const unsubscribe = subscribePrivateStorageInvalidation(() => {
      const visit = live.current;
      if (visit.phase !== 'cancelled' && !ownsVisit(visit)) cancel();
    });
    return () => {
      unsubscribe();
      // A reload releases the lock but must leave the URL or snapshot recoverable.
      if (live.current.phase !== 'cancelled') live.current.controller.abort();
      live.current = { phase: 'cancelled' };
    };
  }, [cancel]);

  const begin = useCallback((input: PendingPrompt | PromptDraft, restore?: () => void, retire?: () => void) => {
    cancel();
    const entry = 'link' in input ? input : undefined;
    const visitId = entry?.visit ?? generateId();
    const key = 'link' in input ? input.link : input.id;
    const original = 'link' in input ? input.link : input;
    const visit: Visit = {
      visitId, epoch: getPrivateAccountLeaveEpoch(),
      storageEpoch: getPrivateStorageEpoch(), owner: getPrivateSwrIdentity(),
      controller: new AbortController(), retire: entry?.retire ?? retire,
    };
    live.current = { ...visit, phase: 'pending', entry, model: original.model };
    const pending = () => live.current.phase === 'pending' && live.current.visitId === visitId && !visit.controller.signal.aborted && ownsVisit(visit);
    void claimPromptLink(key, visit.controller.signal, pending).then(id => {
      const current = live.current;
      if (current.phase !== 'pending' || current.visitId !== visitId || visit.controller.signal.aborted) return;
      if (!id || !ownsVisit(current)) return cancel();
      const link = entry && {
        text: entry.edits.text ?? entry.link.prompt,
        mode: entry.edits.mode === undefined ? entry.link.mode : entry.edits.mode ?? undefined,
        designModule: entry.edits.designModule ?? undefined,
      };
      entry?.retire();
      const model = entry?.edits.model === undefined ? current.model : entry.edits.model ?? undefined;
      const draft = { id, model, source: original.source };
      live.current = { ...visit, phase: 'claimed', draft, link };
      setClaimed(live.current);
      restore?.();
    });
  }, [cancel]);

  const previous = useRef({ route, homeVisit, mode });
  useLayoutEffect(() => {
    const prior = previous.current;
    previous.current = { route, homeVisit, mode };
    // A picker selection may update the router without opening another draft.
    if (active && prior.route === route && prior.homeVisit === homeVisit && prior.mode !== mode
      && live.current.phase === 'pending' && live.current.entry?.edits.mode === mode) return;
    // Leaving the composer while the lock is in flight invalidates its continuation.
    if (live.current.phase === 'pending') cancel();
    if (!active) return;
    const pending = openPendingPromptLink();
    if (!pending) return;
    // The explicit URL supersedes staged internal actions and older return drafts.
    consumeSuperAgentHandoffEntry();
    discardGuestSendDraft();
    begin(pending);
  }, [active, homeVisit, route, mode, begin, cancel]);

  const edit = useCallback((patch: PendingPromptEdits | null) => {
    const current = live.current;
    if (current.phase !== 'pending') return;
    if (!patch || !ownsVisit(current)) return cancel();
    if (current.entry) current.entry.update(patch);
    else if (patch.model !== undefined) current.model = patch.model ?? undefined;
    else cancel();
  }, [cancel]);
  const pick = useCallback((model?: string) => {
    const current = live.current;
    if (current.phase === 'pending') edit({ model: model ?? null });
    if (current.phase === 'claimed') {
      live.current = { ...current, draft: { ...current.draft, model } };
      setClaimed(live.current);
    }
  }, [edit]);
  return { claimed, cancel, edit, pick, restore: begin };
}
