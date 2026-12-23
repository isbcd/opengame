import { motionApi } from '../useWorkspace';
import { readV2ShareReferral } from '../trackingV2';
import type { GameBrief, GameCreated, GameRemixOptions, GameTrailer } from '../../../../shared/game-contract';
import { useCallback, useRef } from 'react';
import { chatHeaders, manualSubmission, type ChatSubmission } from '../../../../shared/chat-submission';
import { captureChatSubmission } from '../chatOwner';

// Only another click on this action may accept the account shown by chatConflict.
// Automatic continuations pass the original submission directly.
export function useGameSubmission() {
  const last = useRef<{ key: string; submission?: ChatSubmission } | null>(null);
  return useCallback((key: string) => {
    const prior = last.current;
    const submission = prior?.key === key && prior.submission?.retry
      ? manualSubmission(prior.submission) : captureChatSubmission();
    last.current = { key, submission };
    return submission;
  }, []);
}

export async function gameCreateKey(submission: ChatSubmission | undefined, input: unknown) {
  const owner = submission?.initial ? await submission.initial : submission?.binding.owner;
  return JSON.stringify([owner, input]);
}

async function submitGame<T>(path: string, body: unknown, submission?: ChatSubmission) {
  const headers = submission ? await chatHeaders(submission) : {};
  return motionApi<T>(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }, undefined, submission?.binding.owner);
}

export const gameSubmissions = {
  create: (brief: GameBrief, submission?: ChatSubmission) =>
    submitGame<GameCreated>('/games', { ...brief, ...readV2ShareReferral() }, submission),
  remix: (id: string, overrides?: GameRemixOptions, submission?: ChatSubmission) =>
    submitGame<GameCreated>(`/games/${encodeURIComponent(id)}/remix`, { ...overrides, ...readV2ShareReferral() }, submission),
  startTrailer: (id: string, submission?: ChatSubmission) => submitGame<GameTrailer>(`/games/${encodeURIComponent(id)}/trailer`, {}, submission),
};
