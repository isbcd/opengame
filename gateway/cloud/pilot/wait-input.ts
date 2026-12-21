import { setTimeout as delay } from 'node:timers/promises';
import type { PilotClient } from '@powerformer-internal/pilot-sdk';
import { observePilotRequest } from '../../../src/observability/gateway-metrics.ts';

const PILOT_QUEUE_CHECK_MS = 5_000;

/**
 * Max silence (no substantive SSE progress and no pending user approval) while an input is `processing`
 * before probing/cancelling. Kept strictly above `LONG_MCP_TOOL_TIMEOUT_MS` (10m) so a timed-out
 * synchronous Cloud MCP tool can return its structured 504 error to Pilot in-turn before cancellation.
 */
export const PILOT_PROCESSING_IDLE_TIMEOUT_MS = 12 * 60_000;

export class PilotQueueTimeout extends Error {}
export class PilotProcessingTimeout extends Error {}

type PilotWaitClient = Pick<PilotClient, 'getInput' | 'waitForInput'>
  & Partial<Pick<PilotClient, 'getTurnApprovals'>>;

export type FinalPilotInput = Awaited<ReturnType<PilotWaitClient['waitForInput']>>;

type StreamProgressUpdate =
  | { kind: 'settled' }
  | { kind: 'draft'; text: string; tools: readonly unknown[]; reset?: boolean };

export function createStreamActivityTracker() {
  let lastActivityAt = Date.now();
  let lastDraftSignature = '';
  const markActivity = () => {
    lastActivityAt = Date.now();
  };
  const recordStreamProgress = (update: StreamProgressUpdate) => {
    if (update.kind === 'settled') {
      lastDraftSignature = '';
      markActivity();
      return;
    }
    if (update.reset && !update.text && update.tools.length === 0) {
      // Pilot SDK yields synthetic empty reset drafts on every 15s SSE idle reconnect;
      // ignore empty reconnect resets so the processing idle watchdog still fires on stalled turns.
      return;
    }
    const signature = JSON.stringify([update.text, update.tools]);
    if (signature !== lastDraftSignature) {
      lastDraftSignature = signature;
      markActivity();
    }
  };
  return {
    getLastActivityAt: () => lastActivityAt,
    markActivity,
    recordStreamProgress,
  };
}

function parseExpiresAtMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

async function probePendingApproval(
  client: PilotWaitClient,
  sessionId: string,
  requestId: string,
  waitSignal: AbortSignal,
): Promise<'pending' | 'none' | 'unknown'> {
  if (typeof client.getTurnApprovals !== 'function') return 'none';
  try {
    const res = await client.getTurnApprovals(sessionId, requestId, {
      signal: AbortSignal.any([waitSignal, AbortSignal.timeout(PILOT_QUEUE_CHECK_MS)]),
    });
    const approvals = (res as { approvals?: unknown } | null)?.approvals;
    if (!Array.isArray(approvals)) return 'none';
    const now = Date.now();
    const hasActivePending = approvals.some((item) => {
      const rec = item as { status?: unknown; expiresAt?: unknown } | null;
      if (rec?.status !== 'pending') return false;
      const expiresAtMs = parseExpiresAtMs(rec.expiresAt);
      return expiresAtMs === null || expiresAtMs > now;
    });
    return hasActivePending ? 'pending' : 'none';
  } catch (error) {
    if (waitSignal.aborted) throw error;
    return 'unknown';
  }
}

/** An HTTP acceptance is only a queue receipt, not proof that a worker has started the input. */
export async function waitForPilotInput(input: {
  client: PilotWaitClient;
  sessionId: string;
  requestId: string;
  signal: AbortSignal;
  queueDeadlineMs?: number;
  processingIdleTimeoutMs?: number;
  getLastActivityAt?: () => number;
  markActivity?: () => void;
  hasStarted?: () => boolean;
  onProcessing?: () => void | Promise<void>;
}): Promise<FinalPilotInput> {
  const { client, sessionId, requestId, signal, queueDeadlineMs, processingIdleTimeoutMs } = input;
  const wait = (waitSignal: AbortSignal) =>
    observePilotRequest('wait_for_input', () => client.waitForInput(sessionId, requestId, waitSignal));
  const hasIdleWatchdog =
    typeof processingIdleTimeoutMs === 'number' && Number.isFinite(processingIdleTimeoutMs) && processingIdleTimeoutMs > 0;
  if (queueDeadlineMs === undefined && !hasIdleWatchdog) return wait(signal);
  const stopCheck = new AbortController();
  const waitSignal = AbortSignal.any([signal, stopCheck.signal]);
  const pending = wait(waitSignal);
  const racers: Promise<FinalPilotInput>[] = [pending];

  if (queueDeadlineMs !== undefined) {
    const checkQueue = async (): Promise<FinalPilotInput> => {
      await delay(queueDeadlineMs, undefined, { signal: waitSignal });
      if (input.hasStarted?.()) return pending;
      const status = await observePilotRequest('get_input', () =>
        client.getInput(sessionId, requestId, AbortSignal.any([waitSignal, AbortSignal.timeout(PILOT_QUEUE_CHECK_MS)])));
      waitSignal.throwIfAborted();
      if (status.state === 'completed' || status.state === 'failed' || status.state === 'cancelled') return status;
      if (status.state === 'queued') throw new PilotQueueTimeout();
      if (status.state !== 'processing') throw new Error('Unknown Pilot input state');
      // Processing can legitimately take much longer, including waiting for approval or media generation.
      input.markActivity?.();
      await input.onProcessing?.();
      return pending;
    };
    racers.push(checkQueue());
  }

  if (hasIdleWatchdog) {
    const checkProcessingIdle = async (): Promise<FinalPilotInput> => {
      while (!waitSignal.aborted) {
        const lastAt = input.getLastActivityAt ? input.getLastActivityAt() : Date.now();
        const remaining = lastAt + processingIdleTimeoutMs - Date.now();
        if (remaining > 0) {
          await delay(remaining, undefined, { signal: waitSignal });
          continue;
        }
        const observedActivityAt = lastAt;
        const status = await observePilotRequest('get_input', () =>
          client.getInput(sessionId, requestId, AbortSignal.any([waitSignal, AbortSignal.timeout(PILOT_QUEUE_CHECK_MS)])));
        waitSignal.throwIfAborted();
        if (status.state === 'completed' || status.state === 'failed' || status.state === 'cancelled') {
          return status;
        }
        if (status.state === 'processing') {
          const approvalState = await probePendingApproval(client, sessionId, requestId, waitSignal);
          waitSignal.throwIfAborted();
          if (approvalState === 'pending' || approvalState === 'unknown') {
            input.markActivity?.();
            continue;
          }
          // Re-check SSE activity after async probes so a turn that emitted progress
          // during the probe is never cancelled as stalled.
          if ((input.getLastActivityAt?.() ?? observedActivityAt) > observedActivityAt) {
            continue;
          }
          throw new PilotProcessingTimeout();
        }
        // Still queued (owned by queueDeadlineMs) or unrecognized: reset activity window and wait.
        input.markActivity?.();
      }
      return pending;
    };
    racers.push(checkProcessingIdle());
  }

  try {
    return await Promise.race(racers);
  } finally {
    stopCheck.abort();
  }
}
