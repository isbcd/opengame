import { useCallback, useEffect, useEffectEvent, useRef } from 'react';
import type { Translate } from '../../i18n/I18n';
import { chatConflict } from '../../utils/chatConflict';
import { submissionConflict, type ChatSubmission } from '../../../../shared/chat-submission';
import { captureChatResponseScope } from '../../utils/chatResponseScope';
import { getPrivateAccountLeaveEpoch, subscribePrivateStorageInvalidation } from '../swrCache';
import { useGameSubmission } from './useGameSubmission';

// A retained drawing must resume under its original owner. Never offer or arm a new-account retry for it.
export function drawingConflict(error: unknown, t: Translate, submission: ChatSubmission | undefined, retained: boolean) {
  if (!retained) return chatConflict(error, t, submission);
  const conflict = error as { status?: number; code?: string; current?: { label: string } };
  if (!submissionConflict(conflict?.status ?? 0, conflict) || !conflict.current) return;
  return conflict.code === 'DRAFT_WORKSPACE_MISMATCH'
    ? t('Switch back to the original workspace to continue this drawing.')
    : t('You are now signed in as {account}. Switch back to the original account to continue this drawing.', { account: conflict.current.label });
}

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
