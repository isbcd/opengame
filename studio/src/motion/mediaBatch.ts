import { chatHeaders, submissionConflict, type ChatOwner, type ChatSubmission } from '../../../shared/chat-submission';
import type { Translate } from '../i18n/I18n';
import { chatConflict } from '../utils/chatConflict';
import { AcceptedChatOutsideScope } from '../utils/chatResponseScope';
import { assetRequest } from './assetClient';
import type { CloudApiError, GenerationJob } from './gatewayClient';

type Request = Record<string, unknown> & { requestId: string };
type Unconfirmed = { request: Request; owner?: ChatOwner; label?: string };
export type PendingBatch = { key: string; fresh: number; unknown: Unconfirmed[]; offer?: { owner: ChatOwner; label: string } };
export class MediaNotice extends Error {}

function sameOwner(a?: ChatOwner, b?: ChatOwner) {
  return a?.user === b?.user && a?.workspace === b?.workspace;
}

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
  if (previous?.fresh && previous.unknown.length && submission?.initial) await chatHeaders(submission);
  const next: PendingBatch = { key, fresh: 0, unknown: [] };
  const requests: { request: Request; replay?: Unconfirmed }[] = [];
  const owner = submission?.binding.owner;
  for (const item of previous?.unknown ?? []) {
    // Finish newly confirmed writes first. A lookup always keeps its own owner, even on a stale page.
    if (previous?.fresh && !sameOwner(item.owner, owner)) {
      next.unknown.push(item);
    } else requests.push({ request: item.request, replay: item });
  }
  const skipped = next.unknown.length;
  for (let index = 0; index < (previous?.fresh ?? count); index++) {
    requests.push({ request: { ...input, requestId: crypto.randomUUID() } });
  }
  onStart?.(requests.map(({ request }) => request.requestId));
  const results = await Promise.allSettled(requests.map(({ request, replay }) => {
    type Result = { job: GenerationJob };
    const bound = replay?.owner ? { binding: { owner: replay.owner } } : submission;
    return bound ? assetRequest<Result>(request, bound) : assetRequest<Result>(request);
  }));
  const createdJobs: GenerationJob[] = [];
  const rejectedReasons: CloudApiError[] = [];
  let conflict: CloudApiError | undefined;
  let lookup: { error: CloudApiError; item: Unconfirmed } | undefined;
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') { createdJobs.push(result.value.job); continue; }
    if (result.reason instanceof AcceptedChatOutsideScope) continue;
    const error: CloudApiError = result.reason;
    const mismatch = submissionConflict(error.status ?? 0, error);
    // A refusal of a lookup says nothing about the original write.
    const { request, replay } = requests[index];
    if (replay) {
      next.unknown.push(replay);
      if (mismatch) lookup ??= { error, item: replay };
    } else if (mismatch || error.applied === false || submission?.unconfirmed) {
      next.fresh++;
      if (mismatch) conflict ??= error;
    } else {
      const offer = previous?.offer;
      next.unknown.push({ request, owner: submission?.binding.owner, label: offer && sameOwner(offer.owner, owner) ? offer.label : undefined });
    }
    rejectedReasons.push(error);
  }
  pending.current = next.fresh || next.unknown.length ? next : null;
  // Choose one response in request order for both the notice and the next manual click.
  if (conflict) {
    const message = mediaConflict(conflict, t, submission);
    if (message) conflict.message = message;
    if (submission?.retry) next.offer = { owner: submission.retry, label: (conflict.current as { label: string }).label };
  } else if (lookup) {
    conflict = lookup.error;
    const owner = lookup.item.label;
    conflict.message = owner
      ? t('You are signed in as {account}. Switch back to {owner} and its original workspace to check this task.',
        { account: (conflict.current as { label: string }).label, owner })
      : mediaConflict(conflict, t, submission, true) ?? conflict.message;
  }
  const unresolved = next.unknown.find(item => item.label)?.label;
  if (!lookup && (skipped || (conflict && next.unknown.length) || unresolved)) {
    const notice = unresolved
      ? t('Some results are unconfirmed. Check them using {owner} in the original workspace.', { owner: unresolved })
      : t('Some results are unconfirmed. Switch back to the original account and workspace to check them.');
    if (conflict) conflict.message += ' ' + notice;
    else conflict = new MediaNotice(notice);
  }
  return { createdJobs, rejectedReasons, conflict };
}
