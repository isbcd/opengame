import { PILOT_MESSAGES } from '../gateway/cloud/pilot/messages.ts';

export const failureCases = [
  ['quota_exceeded', 'top_up', 'TURN_FAILED', PILOT_MESSAGES.quotaExceeded],
  ['model_not_entitled', 'upgrade', 'MODEL_ERROR', PILOT_MESSAGES.modelNotEntitled],
  ['network', undefined, undefined, PILOT_MESSAGES.temporarilyUnavailable],
  ['provider_error', undefined, undefined, PILOT_MESSAGES.turnFailedRetry],
  ['shelf_commit_failed', undefined, undefined, PILOT_MESSAGES.saveUnconfirmed],
  ['partial_commit', undefined, undefined, PILOT_MESSAGES.saveUnconfirmed],
  ['mount_fenced', undefined, undefined, PILOT_MESSAGES.turnFailed],
] as const;

export function failedInput(requestId: string, finalCursor: string | null, reason: string) {
  const failed = { requestId, state: 'failed', finalCursor, reason };
  if (reason !== 'partial_commit' && reason !== 'mount_fenced') return failed;
  // A revision for one mount cannot establish that the entire turn was committed.
  return {
    ...failed,
    reason: 'mount_fenced',
    revisions: { 'shelf-1': 'r-1' },
    error: {
      code: reason === 'partial_commit' ? 'shelf_commit_failed' : 'mount_fenced',
      message: 'private diagnostic: shelf_commit_failed',
      retryable: false,
    },
  };
}
