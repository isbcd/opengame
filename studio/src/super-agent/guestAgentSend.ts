import { claimTicket, issueTicket, takeReceipt, type SendOwner } from '../utils/loginResume';
import type { ChatSubmission } from '../../../shared/chat-submission';

// Keep the verified binding on both chat creation and the legacy first-turn call.
export type LoginSubmission = ChatSubmission & {
  binding: { owner: SendOwner };
  resumed: true;
  conflict?: boolean;
};

export function isLoginSubmission(submission?: ChatSubmission): submission is LoginSubmission {
  return Boolean(submission && 'resumed' in submission && submission.resumed === true);
}

const redirectKey = 'om:sa-login-return.v1';

export function issueAgentReturn() {
  return issueTicket(redirectKey);
}

export async function claimAgentReturn(ticket: string) {
  if (!takeReceipt(ticket)) return false;
  return navigator.locks.request(redirectKey, () => claimTicket(redirectKey, ticket));
}
