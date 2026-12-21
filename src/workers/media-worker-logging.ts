import { isCloudError } from '../contracts/errors.ts';
import type { NodeLensClient } from '@powerformer/lens/node';
import { DelayedError, type Job, type Worker } from 'bullmq';
import { sanitizeV2UpstreamErrorCode } from '../../tracking/v2/contract.ts';
import type { CloudTrackingHandle } from '../cloud-tracking.ts';
import { QUEUE_NAMES } from '../contracts/jobs.ts';
import type { Database } from '../db/client.ts';
import type { Logger } from '../infra/logger.ts';
import { extractTraceCarrier } from '../infra/queues.ts';
import type { RedisEventBus } from '../infra/redis.ts';
import { instrumentBullMqWorker } from '../observability/metrics.ts';
import { finalizeStalledMediaGenerateRow } from '../services/media-job-telemetry.ts';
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

export function runWorkerJobWithLens<T>(
  lens: NodeLensClient | undefined,
  queue: string,
  job: Job,
  fn: () => Promise<T>,
): Promise<T> {
  if (!lens) return fn();
  const { carrier } = extractTraceCarrier(job.data);
  return lens.withCarrier(carrier, fn, {
    requestId: job.id ? String(job.id) : undefined,
    // Keep 4-ID log correlation while suppressing high-frequency 5s repeatable housekeeping root spans.
    disableSpan: job.name === 'create_text_checkpoints',
    spanName: `bullmq.${queue}.${job.name}`,
    spanAttributes: {
      'messaging.system': 'bullmq',
      'messaging.destination.name': queue,
      'messaging.operation.name': job.name,
      ...(job.id ? { 'messaging.message.id': String(job.id) } : {}),
    },
  });
}

export function attachMediaWorkerFailureHandlers(params: {
  readonly workers: readonly Worker[];
  readonly db: Database;
  readonly eventBus: RedisEventBus;
  readonly cloudTracking?: CloudTrackingHandle;
  readonly logger: Logger;
  readonly lens?: NodeLensClient;
}): Set<Promise<void>> {
  const { workers, db, eventBus, cloudTracking, logger, lens } = params;
  const pendingFailures = new Set<Promise<void>>();
  for (const worker of workers) {
    instrumentBullMqWorker(worker.name, worker);
    worker.on('failed', (job, error) => {
      if (error instanceof DelayedError) return;
      if (worker.name === QUEUE_NAMES.mediaGenerate && job?.finishedOn) {
        const raw = extractTraceCarrier(job.data).payload as { jobId?: unknown; workspaceId?: unknown } | null;
        const failedJobId = typeof raw?.jobId === 'string' ? raw.jobId : '';
        const failedWorkspaceId = typeof raw?.workspaceId === 'string' ? raw.workspaceId : '';
        const finalizeStalledRow = finalizeStalledMediaGenerateRow({
          db,
          eventBus,
          cloudTracking,
          jobId: failedJobId,
          workspaceId: failedWorkspaceId,
          error,
        }).catch((settleErr) => {
          logger.error('Failed to finalize terminal BullMQ media-generate failure in PG', {
            bullJobId: job.id,
            error: settleErr,
          });
        });
        pendingFailures.add(finalizeStalledRow);
        void finalizeStalledRow.finally(() => pendingFailures.delete(finalizeStalledRow));
      }
      const logFailure = () => logMediaWorkerFailure(logger, worker.name, job, error);
      if (lens) {
        lens.withCarrier(extractTraceCarrier(job?.data).carrier, logFailure, {
          requestId: job?.id ? String(job.id) : undefined,
          disableSpan: true,
        });
      } else {
        logFailure();
      }
    });
    worker.on('error', (error) => {
      logger.error('Media worker runtime error', { queue: worker.name, error });
    });
  }
  return pendingFailures;
}
