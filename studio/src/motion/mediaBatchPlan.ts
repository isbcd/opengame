import { submissionConflict, type ChatOwner } from '../../../shared/chat-submission';
import type { Translate } from '../i18n/I18n';

export type MediaOwner = ChatOwner & { label?: string };
type Lookup<T> = { request: T; owner?: MediaOwner };
export type MediaState<T> = { owner?: MediaOwner; fresh: number; unknown: Lookup<T>[] };
type Failure = { status?: number; code?: string; current?: unknown };

function sameOwner(a?: ChatOwner, b?: ChatOwner) {
  return a?.user === b?.user && a?.workspace === b?.workspace;
}

// The returned step is both the notice and the work authorized by the next click.
// A rejected lookup never releases its original ID or permits an account change.
export function nextMediaStep<T>(state: MediaState<T>, t: Translate, failure?: Failure) {
  if (!state.fresh && !state.unknown.length) return null;
  const current = failure && submissionConflict(failure.status ?? 0, failure) as MediaOwner | undefined;
  const offer = !state.unknown.length && current && failure?.code === 'DRAFT_OWNER_MISMATCH';
  const responsible = offer
    ? { user: current.user, workspace: state.owner?.workspace ? current.workspace : undefined, label: current.label }
    : state.owner;
  const owner = state.unknown.length ? state.unknown[0].owner : responsible;
  const check = state.unknown.filter(item => sameOwner(item.owner, owner));
  const send = sameOwner(owner, responsible) ? state.fresh : 0;
  const rest: MediaState<T> = {
    owner: responsible, fresh: state.fresh - send,
    unknown: state.unknown.filter(item => !sameOwner(item.owner, owner)),
  };
  let notice: string | undefined;
  if (current && failure?.code === 'DRAFT_WORKSPACE_MISMATCH' && !owner?.label) {
    notice = t('Your workspace changed. Switch back to the original workspace to continue, or start a new draft.');
  } else if (current && !offer) {
    const account = current.label ?? '';
    notice = owner?.label
      ? t('You are signed in as {account}. Switch back to {owner} and its original workspace to check this task.', { account, owner: owner.label })
      : t('You are signed in as {account}. Switch back to the original account and workspace to check this task.', { account });
  } else if (check.length && owner?.label) {
    notice = t('Some results are unconfirmed. Check them using {owner} in the original workspace.', { owner: owner.label });
  } else if (owner?.label) {
    notice = t('You are now signed in as {account}. Sending again will use this account and charge its credits.', { account: owner.label });
  }
  return { owner, check, send, rest, notice, offer: Boolean(offer) };
}

export type MediaStep<T> = NonNullable<ReturnType<typeof nextMediaStep<T>>>;
