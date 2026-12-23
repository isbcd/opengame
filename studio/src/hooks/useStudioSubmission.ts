import { useCallback, useRef } from 'react';
import { manualSubmission, type ChatSubmission } from '../../../shared/chat-submission';
import { captureChatSubmission } from '../motion/chatOwner';

// Only another click on this action may accept the account shown by chatConflict.
// Automatic continuations pass the original submission directly.
export function useStudioSubmission() {
  const last = useRef<{ key: string; submission?: ChatSubmission } | null>(null);
  return useCallback((key: string) => {
    const prior = last.current;
    const submission = prior?.key === key && prior.submission?.retry
      ? manualSubmission(prior.submission) : captureChatSubmission();
    last.current = { key, submission };
    return submission;
  }, []);
}
