import { chatHeaders, submissionConflict, type ChatSubmission } from '../../../shared/chat-submission';
import { useI18n } from '../i18n/I18n';
import { useCallback, useRef } from 'react';
import { useToast } from '../hooks/useToast';
import { MediaNotice, mediaConflict, mediaBatchClick, type PendingBatch } from './mediaBatch';
import { AcceptedChatOutsideScope, captureChatResponseScope } from '../utils/chatResponseScope';
import { assetRequest } from './assetClient';
import type { GenerationJob } from './gatewayClient';
import { getPrivateCacheEpoch } from './swrCache';
import type { CloudAccountSummary } from './cloudAccountTypes';
import { useStudioSubmission } from '../hooks/useStudioSubmission';

// Only localized owner conflicts can bypass the generic diagnostic filter.
export function reportMediaError(report: (message: string, presentation?: 'feedback') => void, error: unknown) {
  if (error instanceof AcceptedChatOutsideScope) return;
  const failure = error as Error & { status: number; code?: string; current?: unknown };
  if (error instanceof MediaNotice || submissionConflict(failure.status, failure)) report(failure.message, 'feedback');
  else report(failure.message);
}

export function useMediaToast() {
  const { toasts, showToast, dismissToast } = useToast();
  const conflictToast = useRef<number | undefined>(undefined);
  const clearConflict = useCallback(() => {
    if (conflictToast.current !== undefined) dismissToast(conflictToast.current);
    conflictToast.current = undefined;
  }, [dismissToast]);
  const onError = useCallback((message: string, presentation?: 'feedback') => {
    if (presentation) clearConflict();
    const id = showToast(message, 'error', presentation);
    if (presentation) conflictToast.current = id;
  }, [showToast, clearConflict]);
  const onInfo = useCallback((message: string) => showToast(message, 'info'), [showToast]);
  return { toasts, showToast, dismissToast, onError, onInfo, clearConflict };
}

export function useMediaBatch(account?: CloudAccountSummary | null) {
  const pending = useRef<PendingBatch | null>(null);
  const { t } = useI18n();
  return () => mediaBatchClick(pending, t, account);
}

export type MediaBatch = ReturnType<typeof mediaBatchClick>;

export function useMediaSubmission() {
  const recoveries = useRef(new Map<string, ChatSubmission>());
  const capture = useStudioSubmission();
  const { t } = useI18n();
  return (key = 'generate', original?: ChatSubmission, recovery = false) => {
    const submission = original ?? (recovery && recoveries.current.get(key) || capture(key));
    const scope = submission && captureChatResponseScope(submission);
    const epoch = getPrivateCacheEpoch();
    const current = () => scope ? scope.current() : epoch === getPrivateCacheEpoch();
    const fail = (error: unknown): never => {
      const message = mediaConflict(error as Error, t, submission, recovery);
      if (recovery && message && submission) recoveries.current.set(key, submission);
      if (message && error instanceof Error) error.message = message;
      throw error;
    };
    // A first publication may invalidate an in-flight catalog read. Never repeat a write.
    async function prepare<T>(read: () => Promise<T>) {
      if (submission) await chatHeaders(submission);
      try { return await read(); }
      catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError' && scope?.hydrated()) return read();
        throw error;
      }
    }
    return {
      current, prepare,
      assertCurrent(cancelled = false) {
        if (cancelled || !current()) throw new DOMException('The active workspace changed.', 'AbortError');
      },
      asset: (args: Record<string, unknown>) => {
        type Result = { job: GenerationJob };
        const request = submission ? assetRequest<Result>(args, submission) : assetRequest<Result>(args);
        return request.then(result => {
          if (recovery) recoveries.current.delete(key);
          return result;
        }, fail);
      },
    };
  };
}

export type MediaSubmission = ReturnType<ReturnType<typeof useMediaSubmission>>;
export { AcceptedChatOutsideScope };
