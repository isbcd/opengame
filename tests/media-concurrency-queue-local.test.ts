import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { StreamUpdate } from '@powerformer-internal/pilot-sdk';
import { createPilotEventTranslator, type PilotMediaJobUpdate } from '../gateway/cloud/pilot/events.ts';
import { busyQueueGuidanceForJob } from '../gateway/media-use.ts';
import { ModelGateway } from '../gateway/service.ts';
import { SuperAgentConversations } from '../gateway/super-agent.ts';
import { WorkspaceStore } from '../workspace.ts';

const JID = '44444444-4444-4444-8444-444444444444';

test('propagates concurrency_limit queue metadata through Pilot event translation, MCP guidance, local ModelGateway two-hop requeue, and SuperAgent turn deadline renewal', async () => {
  // 1. Pilot media_job_progress translation -> stage='queued_concurrency', queueReason='concurrency_limit', concurrencyLimit=4.
  const updates: PilotMediaJobUpdate[] = [];
  const translator = createPilotEventTranslator(() => {}, 'turn-queue-9', undefined, {
    onMediaJobs: batch => { updates.push(...batch); },
  });
  const progress = {
    kind: 'media_job_progress',
    jobs: [
      {
        id: 'vid-1',
        requestId: 'req-vid-1',
        state: 'running',
        phase: 'generating',
        modality: 'video',
        capabilityId: 'text-to-video',
      },
      {
        id: 'vid-5',
        requestId: 'req-vid-5',
        state: 'queued',
        phase: 'queued_busy',
        queueReason: 'concurrency_limit',
        concurrencyLimit: 4,
        modality: 'video',
        capabilityId: 'text-to-video',
      },
    ],
  };
  await translator.apply({
    kind: 'draft',
    text: '',
    reset: false,
    tools: [
      {
        callId: 'call-wait',
        name: 'opendesign_job_read',
        status: 'running',
        text: JSON.stringify(progress),
        details: progress,
      },
    ],
  } as StreamUpdate);

  const queuedUpdate = updates.find(item => item.id === 'vid-5');
  assert.ok(queuedUpdate);
  assert.equal(queuedUpdate.requestId, 'req-vid-5');
  assert.equal(queuedUpdate.state, 'queued');
  assert.equal(queuedUpdate.stage, 'queued_concurrency');
  assert.equal(queuedUpdate.queueReason, 'concurrency_limit');
  assert.equal(queuedUpdate.concurrencyLimit, 4);

  // 2. MCP busyQueueGuidanceForJob distinguishes concurrency_limit vs server_busy without breaking legacy callers.
  const concurrencyGuidance = busyQueueGuidanceForJob(
    {
      state: 'queued',
      phase: 'queued_busy',
      queueReason: 'concurrency_limit',
      nextAttemptAt: 100_000 + 8_000,
    },
    100_000,
  );
  assert.equal(concurrencyGuidance.queueReason, 'concurrency_limit');
  assert.equal(concurrencyGuidance.retryAfterSeconds, 8);
  assert.match(concurrencyGuidance.hint ?? '', /plan concurrency slots are full/i);

  // 3. Local ModelGateway classifyBusyFailure allows confirmed unpaid AMR async remoteTerminal concurrency limits while blocking model_limit_exceeded.
  const tmpStoreDir = await mkdtemp(path.join(os.tmpdir(), 'om-test-local-gw-'));
  try {
    const store = new WorkspaceStore(tmpStoreDir);
    const gw = new ModelGateway(store, { detect: async () => [] });
    try {
      const fakeAccountJob = {
        id: JID,
        modality: 'video',
        model: { id: 'account:happywan-lite', provider: 'account', modelId: 'happywan-lite', label: 'HappyWan', modality: 'video' },
      };
      const asyncConcurrencyBusy = (gw as unknown as {
        classifyBusyFailure: (job: unknown, err: unknown, cur: unknown) => {
          canRequeue: boolean;
          kind?: string;
          queueReason?: string;
        };
      }).classifyBusyFailure(
        fakeAccountJob,
        Object.assign(new Error('Concurrent video limit exceeded'), {
          status: 429,
          upstreamCode: 'video_concurrency_limit_exceeded',
          remoteTerminal: true,
        }),
        { remoteId: 'amr_task_99', remoteTerminal: true },
      );
      assert.equal(asyncConcurrencyBusy.canRequeue, true);
      assert.equal(asyncConcurrencyBusy.kind, 'remote_terminal_busy');
      assert.equal(asyncConcurrencyBusy.queueReason, 'concurrency_limit');

      const rollingQuotaBlocked = (gw as unknown as {
        classifyBusyFailure: (job: unknown, err: unknown, cur: unknown) => { canRequeue: boolean };
      }).classifyBusyFailure(
        fakeAccountJob,
        Object.assign(new Error('5h window exhausted'), {
          status: 429,
          upstreamCode: 'model_limit_exceeded',
        }),
        {},
      );
      assert.equal(rollingQuotaBlocked.canRequeue, false);
    } finally {
      await gw.close();
    }

    // 4. SuperAgent bounded turn deadline lease renewal (+10m per lease, strictly capped at +20m max extra).
    const sa = new SuperAgentConversations(store, {} as never);
    const baseLimitMs = 20 * 60_000;
    const t0 = 1_700_000_000_000;
    const activeStub: Record<string, unknown> = {
      chat: { id: 'chat-lease-1' },
      stopped: false,
      deleted: false,
      turnStartedAt: t0,
      baseTurnLimitMs: baseLimitMs,
      turnDeadlineAt: t0 + baseLimitMs,
      timer: setTimeout(() => {}, 60_000),
    };
    (activeStub.timer as NodeJS.Timeout).unref?.();
    try {
      const renew = (now: number) =>
        (sa as unknown as {
          extendTurnDeadlineForMediaQueue: (
            active: Record<string, unknown>,
            allJobs: Array<{ state: string }>,
            nowMs: number,
          ) => void;
        }).extendTurnDeadlineForMediaQueue(activeStub, [{ state: 'running' }, { state: 'queued' }], now);

      // At t0 + 15m (5m remaining), queued media extends deadline to t0 + 25m (+10m from now).
      renew(t0 + 15 * 60_000);
      assert.equal(activeStub.turnDeadlineAt, t0 + 25 * 60_000);

      // At t0 + 35m, extension is strictly capped at t0 + baseLimitMs + 20m (= t0 + 40m), never unbounded.
      renew(t0 + 35 * 60_000);
      assert.equal(activeStub.turnDeadlineAt, t0 + 40 * 60_000);
    } finally {
      clearTimeout(activeStub.timer as NodeJS.Timeout);
    }
  } finally {
    await rm(tmpStoreDir, { recursive: true, force: true });
  }
});
