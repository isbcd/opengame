import { isArgumentObject } from './tool-arguments.ts';
import type { McpToolCallResponse } from './tool-dispatcher.ts';
import { isCloudError } from '../contracts/errors.ts';
import { GatewayError } from '../services/model-gateway.ts';

export function isFailedBalanceJob(job: unknown): boolean {
  if (!isArgumentObject(job) || job.state !== 'failed' || typeof job.errorCode !== 'string'
    || job.errorCode.toLowerCase() !== 'insufficient_balance') return false;
  // A remote ID also survives a confirmed terminal rejection during polling.
  if (job.outcomeUnknown || job.savePending || job.retryable) return false;
  const error = isArgumentObject(job.result) ? job.result.error : undefined;
  return !(isArgumentObject(error) && (error.outcomeUnknown || error.retryable));
}

export function isBalanceRefusal(error: unknown): boolean {
  if (isCloudError(error)) {
    return error.status === 402 && error.applied === false && error.retryable === false
      && error.details?.reason === 'insufficient_balance';
  }
  return error instanceof GatewayError && error.code === 'insufficient_balance'
    && error.status === 402 && !error.outcomeUnknown && !error.retryable;
}

export function balanceStopResult(result?: Record<string, unknown>, error?: unknown): McpToolCallResponse {
  const details = isCloudError(error) ? error.details : undefined;
  const message = 'Insufficient balance for this generation. Stop submitting this batch and do not retry automatically. '
    + 'Tell the user to check available credits for this model in OpenDesign Console. Wait for their confirmation before resuming.';
  const payload = {
    ...result,
    error: {
      code: 'insufficient_balance', status: 402, message, retryable: false, stopBatch: true,
      ...(details ? { details } : {}),
      ...(!result ? { applied: false, outcomeUnknown: false } : {}),
    },
  };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}
