import type { VideoOrder } from '@shared/types';
import { isInspectableVideoFailure } from '@shared/generation-outcome';
import type { VideoRecoveryResult } from '../api/client';
import type { TaskQueueJob } from '../api/cloudJobs';
import type { TranslationDict } from '../i18n';

type VideoCheck = Pick<VideoOrder, 'id' | 'canvasId' | 'nodeId' | 'status' | 'taskId' | 'errorCode'
  | 'upstreamTaskId' | 'workspaceId' | 'actualCostUsd' | 'waitTimedOut' | 'supersededBy'>;

export function needsVideoCheck(order: VideoOrder) {
  return order.status === 'failed' && isInspectableVideoFailure(order.errorCode) && Boolean(order.upstreamTaskId || order.taskId);
}

// Cloud projects expose the original task on /generation/jobs.
export function cloudVideoCheck(job?: TaskQueueJob): VideoCheck | undefined {
  if (job?.status !== 'error' || !job.nodeId || !job.upstreamTaskId || !isInspectableVideoFailure(job.errorCode)) return;
  return {
    id: job.id, canvasId: job.canvasId, nodeId: job.nodeId, status: 'failed',
    taskId: job.upstreamTaskId, errorCode: job.errorCode,
  };
}

export function videoRecoveryNotice(
  copy: TranslationDict['videoRecovery'], result: VideoRecoveryResult,
  original: { id: string; taskId?: string; upstreamTaskId?: string | null; errorCode?: string | null },
) {
  const id = result.upstreamTaskId || original.upstreamTaskId || original.taskId || original.id;
  if (result.status === 'saved') return;
  if (result.upstreamStatus === 'succeeded') return copy.succeeded(id);
  if (result.upstreamPhase === 'needs_reconciliation' || result.waitTimedOut === 'needs_reconciliation'
    || isInspectableVideoFailure(result.errorCode) || isInspectableVideoFailure(original.errorCode)
    || (result.status === 'failed' && result.safeToRetry === false)) return copy.uncertain(id);
}
