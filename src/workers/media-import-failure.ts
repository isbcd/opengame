import { UnrecoverableError } from 'bullmq';
import { and, eq } from 'drizzle-orm';
import { isTransientNetworkError } from '../../gateway/network.ts';
import { isCloudError } from '../contracts/errors.ts';
import type { JobProgressEvent, ProjectEvent } from '../contracts/events.ts';
import type { MediaIngestPayloadMap } from '../contracts/jobs.ts';
import { asUpdate } from '../db/helpers.ts';
import { uploadTickets } from '../db/schema/blobs-assets.ts';
import { jobs } from '../db/schema/jobs.ts';
import { jobChannel, projectChannel } from '../infra/redis.ts';
import type { MediaIngestDeps } from './media-ingest.ts';

export function isTransientStatus(status: number | undefined): boolean {
  return status === 408 || status === 425 || status === 429 || (status !== undefined && status >= 500 && status < 600);
}

type ImportFailureKind = 'rejected' | 'transient' | 'internal';

function classifyImportFailure(error: unknown, downloading: boolean): ImportFailureKind {
  if (isCloudError(error)) {
    if (error.retryable === true) return 'transient';
    if (error.retryable !== false && (isTransientStatus(error.status) || error.code === 'BLOB_GC_IN_PROGRESS')) {
      return 'transient';
    }
    switch (error.code) {
      case 'INVALID_ARGUMENT':
      case 'INVALID_PATH':
      case 'SSRF_BLOCKED':
      case 'ASSET_TOO_LARGE':
      case 'LIBRARY_STORAGE_LIMIT':
      case 'LIBRARY_QUOTA_EXCEEDED':
      case 'NOT_FOUND':
      case 'PROJECT_NOT_FOUND':
      case 'PROJECT_TRASHED':
      case 'ASSET_NOT_FOUND':
      case 'ASSET_VERSION_UNAVAILABLE':
      case 'WORKSPACE_FORBIDDEN':
        return 'rejected';
      default:
        return 'internal';
    }
  }

  // ENOTFOUND for the supplied URL is permanent. DNS failures reaching our own storage or DB are operational.
  const err = error as {
    code?: string;
    cause?: { code?: string };
    status?: number;
    $metadata?: { httpStatusCode?: number };
  } | undefined;
  if (downloading && (err?.code ?? err?.cause?.code) === 'ENOTFOUND') return 'rejected';
  if (isTransientStatus(err?.status ?? err?.$metadata?.httpStatusCode) || isTransientNetworkError(error)) {
    return 'transient';
  }
  return 'internal';
}

/** BullMQ stops on this error. Keep the original exception for the worker's structured failure log. */
export class TerminalMediaImportError extends UnrecoverableError {
  readonly rejected: boolean;
  readonly code?: string;
  readonly status?: number;

  constructor(message: string, cause: unknown, rejected: boolean) {
    super(message);
    this.name = 'UnrecoverableError';
    this.cause = cause;
    this.rejected = rejected;
    if (isCloudError(cause)) {
      this.code = cause.code;
      this.status = cause.status;
    } else if (cause instanceof Error && 'code' in cause && typeof cause.code === 'string') {
      this.code = cause.code;
    }
  }
}

export async function failMediaImport(
  deps: Pick<MediaIngestDeps, 'db' | 'eventBus' | 'isFinalAttempt'>,
  payload: MediaIngestPayloadMap['upload_commit' | 'url_fetch'],
  error: unknown,
  downloading = false,
): Promise<never> {
  const kind = classifyImportFailure(error, downloading);
  const now = new Date();
  const jobScope = and(eq(jobs.id, payload.jobId), eq(jobs.workspaceId, payload.workspaceId));
  if (kind === 'transient' && deps.isFinalAttempt === false) {
    // Do not fail the ticket or notify clients while BullMQ still has attempts left.
    await deps.db.update(jobs)
      .set(asUpdate(jobs, { state: 'queued', stage: 'queued', updatedAt: now }))
      .where(jobScope);
    throw error;
  }

  const upload = 'uploadId' in payload;
  const message = error instanceof Error ? error.message : upload ? 'Upload commit failed' : 'URL import failed';
  const errorCode = isCloudError(error) ? error.code : upload ? 'UPLOAD_COMMIT_FAILED' : 'URL_FETCH_FAILED';
  await Promise.allSettled([
    ...(upload ? [
      deps.db
        .update(uploadTickets)
        .set(asUpdate(uploadTickets, { state: 'failed', error: message, updatedAt: now }))
        .where(and(eq(uploadTickets.id, payload.uploadId), eq(uploadTickets.workspaceId, payload.workspaceId))),
    ] : []),
    deps.db
      .update(jobs)
      .set(
        asUpdate(jobs, {
          state: 'failed',
          stage: 'failed',
          failureStage: upload ? 'upload_commit' : 'url_fetch',
          errorCode,
          errorMessage: message,
          terminalAt: now,
          updatedAt: now,
        }),
      )
      .where(jobScope),
    deps.eventBus.publish(jobChannel(payload.jobId), {
      jobId: payload.jobId,
      workspaceId: payload.workspaceId,
      projectId: payload.targetProjectId ?? null,
      kind: 'media_ingest',
      state: 'failed',
      stage: 'failed',
      progress: 0,
      errorCode,
      errorMessage: message,
      ts: Date.now(),
    } satisfies JobProgressEvent),
    ...(payload.targetProjectId
      ? [
          deps.eventBus.publish(projectChannel(payload.workspaceId, payload.targetProjectId), {
            type: 'media-ingest-status',
            workspaceId: payload.workspaceId,
            projectId: payload.targetProjectId,
            ...(upload ? { ticketId: payload.uploadId } : {}),
            jobId: payload.jobId,
            filename: payload.name,
            ...(payload.targetPath ? { targetPath: payload.targetPath } : {}),
            source: upload ? 'web_upload' : 'mcp_url',
            state: 'failed',
            stage: 'failed',
            error: message,
            ts: Date.now(),
          } satisfies ProjectEvent),
        ]
      : []),
  ]);
  if (kind === 'transient') throw error;
  throw new TerminalMediaImportError(message, error, kind === 'rejected');
}
