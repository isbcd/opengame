import { claimTicket, issueTicket, takeReceipt } from '../utils/loginResume';

const redirectKey = 'om:sa-login-return.v1';

export function issueAgentReturn() {
  return issueTicket(redirectKey);
}

export async function claimAgentReturn(ticket: string) {
  if (!takeReceipt(ticket)) return false;
  return navigator.locks.request(redirectKey, () => claimTicket(redirectKey, ticket));
}
