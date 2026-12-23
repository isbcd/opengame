import { useCallback, useEffect, useEffectEvent, useRef } from 'react';
import type { ChatSubmission } from '../../../../shared/chat-submission';
import { captureChatResponseScope } from '../../utils/chatResponseScope';
import { getPrivateAccountLeaveEpoch, subscribePrivateStorageInvalidation } from '../swrCache';
import { useGameSubmission } from './useGameSubmission';

export function useDrawingSubmission(gameId: string, reset: () => void) {
  const capture = useGameSubmission();
  const last = useRef<{ submission?: ChatSubmission; current: () => boolean; leave: number } | undefined>(undefined);
  const clear = useEffectEvent(reset);
  useEffect(() => subscribePrivateStorageInvalidation(() => {
    const draw = last.current;
    // First confirmation may precede the click's own summary. Check the resolved owner before using any result.
    if (draw && draw.leave === getPrivateAccountLeaveEpoch() &&
      (draw.current() || (draw.submission && !draw.submission.binding.owner))) return;
    last.current = undefined;
    clear();
  }), []);
  return useCallback((prompt: string, resume: boolean) => {
    if (resume) return last.current;
    const leave = getPrivateAccountLeaveEpoch();
    const submission = capture(JSON.stringify([gameId, prompt, leave]));
    const { current } = captureChatResponseScope(submission);
    last.current = { submission, current, leave };
    return last.current;
  }, [capture, gameId]);
}
