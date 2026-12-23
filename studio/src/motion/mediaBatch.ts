import { submissionConflict, type ChatSubmission } from '../../../shared/chat-submission';
import { nextMediaStep, type MediaState, type MediaStep, type MediaOwner } from './mediaBatchPlan';
import type { CloudAccountSummary } from './cloudAccountTypes';
import type { Translate } from '../i18n/I18n';
import { chatConflict } from '../utils/chatConflict';
import { captureChatSubmission } from './chatOwner';
import { getPrivateCacheEpoch } from './swrCache';
import { AcceptedChatOutsideScope, captureChatResponseScope } from '../utils/chatResponseScope';
import { assetRequest } from './assetClient';
import type { CloudApiError, GenerationJob } from './gatewayClient';

type Request = Record<string, unknown> & { requestId: string };
export type PendingBatch = { key: string; step: MediaStep<Request> };
export class MediaNotice extends Error {}

export function mediaConflict(error: CloudApiError, t: Translate, submission?: ChatSubmission, originalOnly = false) {
  if (!submissionConflict(error.status ?? 0, error)) return;
  if (originalOnly) {
    const { label } = error.current as { label: string };
    return t('You are signed in as {account}. Switch back to the original account and workspace to check this task.', { account: label });
  }
  return chatConflict(error, t, submission, undefined,
    t('Your workspace changed. Switch back to the original workspace to continue, or start a new draft.'));
}

export function mediaBatchClick(
  pending: { current: PendingBatch | null }, t: Translate, account?: CloudAccountSummary | null,
  capture: () => ChatSubmission | undefined = captureChatSubmission,
  display?: { visible?: PendingBatch; confirmed: boolean; show: (batch: PendingBatch | null) => void; current: () => boolean },
) {
  let click: { key: string; submission?: ChatSubmission; current: () => boolean } | undefined;
  return {
    current: () => click?.current() ?? false,
    reportable: (error: unknown) => !(error instanceof MediaNotice) && (!display || display.current()),
    async batch(input: Record<string, unknown>, count: number, onStart?: (ids: string[]) => void) {
      // Both composers finish building the input synchronously, before the first await.
      const key = JSON.stringify([input, count]);
      const previous = pending.current?.key === key ? pending.current.step : null;
      if (!click) {
        // A displayed step must still match the final payload, even if model defaults changed.
        if (display?.visible && (!previous || display.visible !== pending.current)) {
          display.show(previous ? pending.current : null);
          throw new MediaNotice(display.visible.step.notice);
        }
        if (display && previous?.notice && (!display.visible || !display.confirmed)) {
          const owner = previous.owner;
          if (owner && (owner.user !== account?.userId || (owner.workspace && owner.workspace !== account.activeWorkspace?.id))) {
            if (!display.visible) display.show(pending.current);
            throw new MediaNotice(previous.notice);
          }
        }
        display?.show(null);
        const submission = previous?.owner ? { binding: { owner: previous.owner } } : capture();
        const epoch = getPrivateCacheEpoch();
        const current = submission ? captureChatResponseScope(submission).current : () => epoch === getPrivateCacheEpoch();
        click = { key, submission, current };
      } else if (key !== click.key || !previous || previous.offer || previous.check.length || !click.current()) {
        throw new DOMException('The active submission changed.', 'AbortError');
      }
      const bound = click.submission;
      const step = previous ?? nextMediaStep<Request>({ owner: bound?.binding.owner, fresh: count, unknown: [] }, t)!;
      const result = await executeStep(step, bound, t, input, onStart, account);
      pending.current = result.next && { key, step: result.next };
      if (display?.current()) display.show(result.next?.notice ? pending.current : null);
      return result;
    },
  };
}

async function executeStep(
  step: MediaStep<Request>, bound: ChatSubmission | undefined, t: Translate, input: Record<string, unknown>,
  onStart?: (ids: string[]) => void, account?: CloudAccountSummary | null,
) {
  const requests = [
    ...step.check.map(item => item.request),
    ...Array.from({ length: step.send }, () => ({ ...input, requestId: crypto.randomUUID() })),
  ];
  onStart?.(requests.map(request => request.requestId));
  const results = await Promise.allSettled(requests.map(request => {
    type Result = { job: GenerationJob };
    return bound ? assetRequest<Result>(request, bound) : assetRequest<Result>(request);
  }));
  const createdJobs: GenerationJob[] = [];
  const rejectedReasons: CloudApiError[] = [];
  // A cold click obtains its owner in the transport, before the first POST.
  const owner: MediaOwner | undefined = step.owner ?? bound?.binding.owner;
  const remaining: MediaState<Request> = { ...step.rest, owner: step.rest.owner ?? owner, unknown: [] };
  let mismatch: CloudApiError | undefined;
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') { createdJobs.push(result.value.job); continue; }
    if (result.reason instanceof AcceptedChatOutsideScope) continue;
    const error: CloudApiError = result.reason;
    const refused = submissionConflict(error.status ?? 0, error);
    if (refused) mismatch ??= error;
    if (index >= step.check.length && (refused || error.applied === false || bound?.unconfirmed)) remaining.fresh++;
    else remaining.unknown.push({ request: requests[index], owner });
    rejectedReasons.push(error);
  }
  remaining.unknown.push(...step.rest.unknown);
  if (mismatch && remaining.unknown.length && account?.userId && owner?.user === account.userId && !owner.label) {
    const label = account.user?.email || account.user?.name;
    for (const item of remaining.unknown) if (item.owner === owner) item.owner = { ...owner, label };
  }
  const next = nextMediaStep(remaining, t, mismatch);
  const conflict = next?.notice ? new MediaNotice(next.notice) : undefined;
  return { createdJobs, rejectedReasons, conflict, next };
}
