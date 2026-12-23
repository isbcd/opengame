import { chatHeaders, submissionConflict, type ChatOwner, type ChatSubmission } from '../../../shared/chat-submission';
import type { Translate } from '../i18n/I18n';
import { chatConflict } from '../utils/chatConflict';
import { AcceptedChatOutsideScope } from '../utils/chatResponseScope';
import { assetRequest } from './assetClient';
import type { CloudApiError, GenerationJob } from './gatewayClient';

type Request = Record<string, unknown> & { requestId: string };
type Unconfirmed = { request: Request; owner?: ChatOwner };
export type PendingBatch = { key: string; fresh: number; unknown: Unconfirmed[] };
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

export async function submitMediaBatch(
  pending: { current: PendingBatch | null }, submission: ChatSubmission | undefined, t: Translate,
  input: Record<string, unknown>, count: number, onStart?: (ids: string[]) => void,
) {
  const key = JSON.stringify([input, count]);
  const previous = pending.current?.key === key ? pending.current : null;
  if (previous?.unknown.length && submission?.initial) await chatHeaders(submission);
  const next: PendingBatch = { key, fresh: 0, unknown: [] };
  const requests: Request[] = [];
  const owner = submission?.binding.owner;
  for (const item of previous?.unknown ?? []) {
    if (item.owner?.user === owner?.user && item.owner?.workspace === owner?.workspace) requests.push(item.request);
    else next.unknown.push(item);
  }
  const replayCount = requests.length;
  const skipped = next.unknown.length;
  for (let index = 0; index < (previous?.fresh ?? count); index++) requests.push({ ...input, requestId: crypto.randomUUID() });
  onStart?.(requests.map(request => request.requestId));
  const results = await Promise.allSettled(requests.map(request => {
    type Result = { job: GenerationJob };
    return submission ? assetRequest<Result>(request, submission) : assetRequest<Result>(request);
  }));
  const createdJobs: GenerationJob[] = [];
  const rejectedReasons: CloudApiError[] = [];
  let conflict: CloudApiError | undefined;
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') { createdJobs.push(result.value.job); continue; }
    if (result.reason instanceof AcceptedChatOutsideScope) continue;
    const error: CloudApiError = result.reason;
    const mismatch = submissionConflict(error.status ?? 0, error);
    // A refusal of a lookup says nothing about the original write.
    if (index >= replayCount && (mismatch || error.applied === false || submission?.unconfirmed)) next.fresh++;
    else next.unknown.push({ request: requests[index], owner: submission?.binding.owner });
    if (mismatch) conflict ??= error;
    rejectedReasons.push(error);
  }
  pending.current = next.fresh || next.unknown.length ? next : null;
  // Choose one response in request order for both the notice and the next manual click.
  if (conflict) {
    const message = mediaConflict(conflict, t, submission, !next.fresh);
    if (message) conflict.message = message;
  }
  if (skipped || (conflict && next.unknown.length && next.fresh)) {
    const notice = t('Some results are unconfirmed. Switch back to the original account and workspace to check them.');
    if (conflict) conflict.message += ' ' + notice;
    else conflict = new MediaNotice(notice);
  }
  return { createdJobs, rejectedReasons, conflict };
}
