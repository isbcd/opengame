import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { currentGameUrl, replaceGameUrl } from '../gameHostBoundary/chrome';
import {
  getPrivateAccountLeaveEpoch, getPrivateStorageEpoch, getPrivateSwrIdentity,
  isCurrentPrivateStorageEpoch, subscribePrivateStorageInvalidation,
} from '../motion/swrCache';
import { consumeSuperAgentHandoffEntry } from '../motion/superAgentHandoff';
import { discardGuestSendDraft } from '../utils/guestSendDraftSession';
import { claimPromptLink, type PromptDraft } from './promptDraft';
import { readSuperAgentPromptLink, SUPER_AGENT_PROMPT_PARAMS, withoutSuperAgentPromptLink, type PromptLink } from './superAgentPromptLink';

type Visit = {
  number: number;
  epoch: number;
  storageEpoch: number;
  owner: string | null;
  controller: AbortController;
  retire?: () => void;
  model?: string;
};
type Claim =
  | { phase: 'cancelled' }
  | (Visit & { phase: 'pending' })
  | (Visit & { phase: 'claimed'; draft: PromptDraft; link?: PromptLink });

function ownsVisit(visit: Visit) {
  return visit.epoch === getPrivateAccountLeaveEpoch()
    && (visit.owner === null || (visit.owner === getPrivateSwrIdentity() && isCurrentPrivateStorageEpoch(visit.storageEpoch)));
}

// Keep the live transition synchronous. A storage notification can arrive between
// a render and its effects, or before a queued digest or lock callback resumes.
export function usePromptClaim(active: boolean, homeVisit: number | undefined, route: string | null, mode: string | null) {
  const serial = useRef(0);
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

  const begin = useCallback((input: PromptLink | PromptDraft, restore?: () => void, retire?: () => void) => {
    cancel();
    const visit: Visit = {
      number: ++serial.current, epoch: getPrivateAccountLeaveEpoch(),
      storageEpoch: getPrivateStorageEpoch(), owner: getPrivateSwrIdentity(),
      controller: new AbortController(), retire, model: input.model,
    };
    live.current = { ...visit, phase: 'pending' };
    const pending = () => live.current.phase === 'pending' && live.current.number === visit.number && ownsVisit(visit);
    const key = 'id' in input ? input.id : input;
    void claimPromptLink(key, visit.controller.signal, pending).then(id => {
      const current = live.current;
      if (current.phase !== 'pending' || current.number !== visit.number) return;
      if (!id || !ownsVisit(current)) return cancel();
      const link = 'prompt' in input ? input : undefined;
      if (link) retire?.();
      const draft = { id, model: current.model, source: input.source };
      live.current = { ...current, phase: 'claimed', draft, link };
      setClaimed(live.current);
      restore?.();
    });
  }, [cancel]);

  useLayoutEffect(() => {
    // Leaving the composer while the lock is in flight invalidates its continuation.
    if (live.current.phase === 'pending') cancel();
    if (!active) return;
    const url = currentGameUrl();
    if (!SUPER_AGENT_PROMPT_PARAMS.some(key => key !== 'mode' && url.searchParams.has(key))) return;
    const retire = () => {
      if (currentGameUrl().href === url.href) replaceGameUrl(withoutSuperAgentPromptLink(url.href));
    };
    const link = readSuperAgentPromptLink(url.search);
    if (!link) return retire();
    // The explicit URL supersedes staged internal actions and older return drafts.
    consumeSuperAgentHandoffEntry();
    discardGuestSendDraft();
    begin(link, undefined, retire);
  }, [active, homeVisit, route, mode, begin, cancel]);

  const edit = useCallback(() => {
    if (live.current.phase === 'pending') cancel();
  }, [cancel]);
  const pick = useCallback((model?: string) => {
    const current = live.current;
    if (current.phase === 'pending') current.model = model;
    if (current.phase === 'claimed') {
      live.current = { ...current, draft: { ...current.draft, model } };
      setClaimed(live.current);
    }
  }, []);
  return { claimed, cancel, edit, pick, restore: begin };
}
