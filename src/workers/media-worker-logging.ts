import { isCloudError } from '../contracts/errors.ts';
import type { Job } from 'bullmq';
import { sanitizeV2UpstreamErrorCode } from '../../tracking/v2/contract.ts';
import type { Logger } from '../infra/logger.ts';
import { GatewayError, normalizeGatewayErrorCode } from '../services/model-gateway.ts';
import { TerminalMediaImportError } from './media-import-failure.ts';

export function generationFailureCode(error: unknown): string {
  if (isCloudError(error)) return error.code;
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(code) ? code : 'MEDIA_GENERATE_FAILED';
}

// A bare HTTP 402 also normalizes to insufficient_balance. Require an explicit
// gateway refusal before lowering log severity.
export function persistedBalanceRejection(error: unknown): GatewayError | undefined {
  return error instanceof GatewayError
    && error.status === 402
    && error.code === 'insufficient_balance'
    && normalizeGatewayErrorCode(error.upstreamCode ?? '') === 'insufficient_balance'
    && !error.retryable
    && !error.outcomeUnknown
    ? new PersistedBalanceRejection(error)
    : undefined;
}

/** Only emitted after the worker has persisted the failed submission. */
class PersistedBalanceRejection extends GatewayError {
  constructor(cause: GatewayError) {
    super(cause.code, cause.message, cause);
    this.cause = cause;
  }
}

export function buildMediaWorkerFailureLogFields(
  queue: string,
  job: Pick<Job, 'id' | 'name'> | undefined,
  error: unknown,
): Record<string, unknown> {
  const upstreamErrorCode =
    error instanceof GatewayError && typeof error.upstreamCode === 'string'
      ? sanitizeV2UpstreamErrorCode(error.upstreamCode)
      : undefined;
  return {
    queue,
    bullJobId: job?.id,
    jobName: job?.name,
    ...(upstreamErrorCode ? { upstreamErrorCode } : {}),
    error,
  };
}

export function logMediaWorkerFailure(
  logger: Logger,
  queue: string,
  job: Pick<Job, 'id' | 'name'> | undefined,
  error: unknown,
): void {
  const terminal = error instanceof TerminalMediaImportError;
  const balanceRejected = error instanceof PersistedBalanceRejection;
  const fields = buildMediaWorkerFailureLogFields(queue, job, terminal || balanceRejected ? error.cause : error);
  const level = (terminal && error.rejected) || balanceRejected ? 'warn' : 'error';
  logger[level]('Media worker job failed', fields);
}
