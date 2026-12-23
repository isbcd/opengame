import { chatHeaders, type ChatSubmission } from '../../../shared/chat-submission';
import { useI18n } from '../i18n/I18n';
import { chatConflict } from '../utils/chatConflict';
import { AcceptedChatOutsideScope, captureChatResponseScope } from '../utils/chatResponseScope';
import { assetRequest } from './assetClient';
import { type GenerationJob } from './gatewayClient';
import { getPrivateCacheEpoch } from './swrCache';
import { useStudioSubmission } from './useStudioSubmission';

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
    return {
      current, prepare,
      assertCurrent(cancelled = false) {
        if (cancelled || !current()) throw new DOMException('The active workspace changed.', 'AbortError');
      },
      asset: (args: Record<string, unknown>) => {
        type Result = { job: GenerationJob };
        return (submission ? assetRequest<Result>(args, submission) : assetRequest<Result>(args)).catch(fail);
      },
    };
  };
}

export type MediaSubmission = ReturnType<ReturnType<typeof useMediaSubmission>>;
export { AcceptedChatOutsideScope };
