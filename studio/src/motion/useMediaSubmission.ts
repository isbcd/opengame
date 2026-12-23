import { chatHeaders, submissionConflict, type ChatSubmission } from '../../../shared/chat-submission';
import { useI18n } from '../i18n/I18n';
import { chatConflict } from '../utils/chatConflict';
import { AcceptedChatOutsideScope, captureChatResponseScope } from '../utils/chatResponseScope';
import { assetRequest } from './assetClient';
import { generateAsset, type GenerateInput, type GenerationJob } from './gatewayClient';
import { getPrivateCacheEpoch } from './swrCache';
import { useStudioSubmission } from '../hooks/useStudioSubmission';

// Only localized owner conflicts can bypass the generic diagnostic filter.
export function reportMediaError(report: (message: string, presentation?: 'feedback') => void, error: unknown) {
  if (error instanceof AcceptedChatOutsideScope) return;
  const failure = error as Error & { status: number; code?: string; current?: unknown };
  if (submissionConflict(failure.status, failure)) report(failure.message, 'feedback');
  else report(failure.message);
}

export function useMediaSubmission() {
  const capture = useStudioSubmission();
  const { t } = useI18n();
  return (key = 'generate', original?: ChatSubmission) => {
    const submission = original ?? capture(key);
    const scope = submission && captureChatResponseScope(submission);
    const epoch = getPrivateCacheEpoch();
    const current = () => scope ? scope.current() : epoch === getPrivateCacheEpoch();
    const fail = (error: unknown): never => {
      const message = chatConflict(error, t, submission);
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
    function assertCurrent(cancelled = false) {
      if (cancelled || !current()) throw new DOMException('The active workspace changed.', 'AbortError');
    }
    return {
      current, prepare, assertCurrent,
      model: (input: GenerateInput) => generateAsset(input, { submission, prepare, assertCurrent }).catch(fail),
      asset: (args: Record<string, unknown>) => {
        type Result = { job: GenerationJob };
        return (submission ? assetRequest<Result>(args, submission) : assetRequest<Result>(args)).catch(fail);
      },
    };
  };
}

export type MediaSubmission = ReturnType<ReturnType<typeof useMediaSubmission>>;
export { AcceptedChatOutsideScope };
