import type { Job } from 'bullmq';
import { sanitizeV2UpstreamErrorCode } from '../../tracking/v2/contract.ts';
import type { Logger } from '../infra/logger.ts';
import { GatewayError } from '../services/model-gateway.ts';
import { TerminalMediaImportError } from './media-import-failure.ts';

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
  const fields = buildMediaWorkerFailureLogFields(queue, job, terminal ? error.cause : error);
  const level = terminal && error.rejected ? 'warn' : 'error';
  logger[level]('Media worker job failed', fields);
}
