import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import { CloudError } from '../../src/contracts/errors.ts';
import { balanceStopResult, isBalanceRefusal, isFailedBalanceJob } from '../../src/mcp/media-balance-result.ts';
import {
  MCP_RECOVERY_OUTBOX_CHANNEL,
  MCP_RECOVERY_OUTBOX_KEY,
  McpRecoveryReporter,
  mcpRecoveryRelayReporter,
  mcpRecoveryReporterFromConfig,
  type McpRecoveryEvent,
  type McpRecoveryRedis,
} from '../../src/services/mcp-recovery-reporter.ts';
import {
  buildCloudBalanceLowGuidance,
  clearMediaBalanceCircuit,
  isInsufficientBalanceError,
  isMediaBalanceCircuitOpen,
  isWalletInsufficientBalanceCode,
  resetMediaBalanceCircuitForTests,
  tripMediaBalanceCircuit,
} from '../../src/services/media-balance-circuit.ts';
import {
  GatewayError,
  hasSpendableWalletBalance,
  isWalletBalanceDepleted,
} from '../../src/services/model-gateway.ts';
import { processMediaGenerateJob, type PlatformModelGateway } from '../../src/workers/media-generate.ts';
import { createLogger } from '../../src/infra/logger.ts';
import { createFakeDb, InMemoryStorage, JID_A, WID_A } from './worker-media-fixtures.ts';

/**
 * Minimal in-memory emulator of the atomic Lua transition in `McpRecoveryReporter`
 * so multi-pod single-winner election can be verified deterministically without a live Redis server.
 */
function createSharedRecoveryRedis(): McpRecoveryRedis {
  const store = new Map<string, string>();
  return {
    async get(key: string): Promise<string | null> {
      return store.get(key) ?? null;
    },
    async eval(_script: string, _numkeys: number, ...args: (string | number)[]): Promise<unknown> {
      const key = String(args[0]);
      const event = String(args[1]);
      const newId = String(args[2]);
      const at = Number(args[3]);
      const roundTtl = Number(args[4]);
      const jobCreatedAt = Number(args[6] ?? 0);
      const skewMs = Number(args[7] ?? 1000);
      const raw = store.get(key);
      const state = raw ? (JSON.parse(raw) as { id: string; blockedAtMs: number; clearedAtMs?: number; still402AtMs?: number }) : null;

      if (event === 'blocked') {
        if (state) {
          if (
            jobCreatedAt > 0
            && (jobCreatedAt + skewMs < state.blockedAtMs || (state.clearedAtMs !== undefined && jobCreatedAt + skewMs < state.clearedAtMs))
          ) {
            return ['noop', state.id, '0'];
          }
          if (state.clearedAtMs !== undefined && at <= state.clearedAtMs) {
            return ['noop', state.id, String(state.clearedAtMs)];
          }
          if (state.clearedAtMs === undefined && at - state.blockedAtMs <= roundTtl * 1000) {
            return ['noop', state.id, String(state.blockedAtMs)];
          }
        }
        store.set(key, JSON.stringify({ id: newId, blockedAtMs: at }));
        return ['emit', newId, String(at)];
      }
      if (!state) return ['noop', '', '0'];
      if (event === 'cleared') {
        if (state.clearedAtMs !== undefined || at + skewMs < state.blockedAtMs) {
          return ['noop', state.id, String(state.clearedAtMs ?? 0)];
        }
        const emittedAt = Math.max(at, state.blockedAtMs);
        state.clearedAtMs = emittedAt;
        store.set(key, JSON.stringify(state));
        return ['emit', state.id, String(emittedAt)];
      }
      if (event === 'still_402') {
        if (jobCreatedAt > 0 && jobCreatedAt + skewMs < state.blockedAtMs) {
          return ['noop', state.id, '0'];
        }
        if (state.still402AtMs !== undefined || at + skewMs < state.blockedAtMs) {
          return ['noop', state.id, String(state.still402AtMs ?? 0)];
        }
        if (state.clearedAtMs !== undefined && at > state.clearedAtMs) {
          return ['noop', state.id, '0'];
        }
        const emittedAt = Math.max(at, state.blockedAtMs);
        state.still402AtMs = emittedAt;
        store.set(key, JSON.stringify(state));
        return ['emit', state.id, String(emittedAt)];
      }
      return ['noop', '', '0'];
    },
  };
}

afterEach(() => {
  resetMediaBalanceCircuitForTests();
});

describe('OPEND-8250 MCP 402 guidance, balance circuit, and AMR recovery reporting', () => {
  it('builds a clickable attributed top-up URL and stops external MCP batches on both sync 402 and failed async jobs', () => {
    const guidance = buildCloudBalanceLowGuidance({
      modality: 'image',
      entrySurface: 'mcp_assets_use',
      host: 'cursor',
    });
    assert.equal(guidance.retryable, false);
    assert.equal(guidance.reason, 'insufficient_balance');
    assert.match(guidance.topupUrl, /^https:\/\/open-design\.ai\/cloud\/dashboard\?billing=recharge/);
    assert.equal(guidance.topupLink, guidance.topupUrl);
    assert.equal(guidance.topup.url, guidance.topupUrl);

    const syncError = new CloudError('FORBIDDEN', guidance.message, {
      status: 402,
      applied: false,
      retryable: false,
      details: {
        retryable: false,
        reason: guidance.reason,
        instruction: guidance.instruction,
        topupUrl: guidance.topupUrl,
        topupLink: guidance.topupLink,
        topup: guidance.topup,
      },
    });
    assert.equal(isBalanceRefusal(syncError), true);
    const syncStop = balanceStopResult(undefined, syncError);
    assert.equal(syncStop.isError, true);
    const syncErr = (syncStop.structuredContent as { error: Record<string, unknown> }).error;
    assert.equal(syncErr.status, 402);
    assert.equal(syncErr.stopBatch, true);
    assert.equal(syncErr.retryable, false);
    assert.equal((syncErr.details as Record<string, unknown>).topupUrl, guidance.topupUrl);

    const asyncJob = {
      id: randomUUID(),
      state: 'failed',
      modality: 'video',
      errorCode: 'insufficient_balance',
      outcomeUnknown: false,
      savePending: false,
      retryable: false,
    };
    assert.equal(isFailedBalanceJob(asyncJob), true);
    assert.equal(isFailedBalanceJob({ ...asyncJob, outcomeUnknown: true }), false);
    assert.equal(isFailedBalanceJob({ ...asyncJob, retryable: true }), false);
    assert.equal(isFailedBalanceJob({ ...asyncJob, savePending: true }), false);

    const asyncStop = balanceStopResult({ job: asyncJob });
    const asyncErr = (asyncStop.structuredContent as { error: Record<string, unknown> }).error;
    assert.equal(asyncErr.stopBatch, true);
    assert.match(String((asyncErr.details as Record<string, unknown>).topupUrl), /billing=recharge/);

    // Signup grant, quota, past-due, and plan entitlement codes are excluded from strict wallet recovery.
    assert.equal(isInsufficientBalanceError('INSUFFICIENT_BALANCE'), true);
    assert.equal(isInsufficientBalanceError('SIGNUP_GRANT_EXHAUSTED'), false);
    assert.equal(isInsufficientBalanceError('TIER_MODEL_NOT_ENTITLED'), false);
    assert.equal(isInsufficientBalanceError('PLAN_NOT_INCLUDED'), false);
    assert.equal(isWalletInsufficientBalanceCode('INSUFFICIENT_BALANCE'), true);
    assert.equal(isWalletInsufficientBalanceCode('QUOTA_EXCEEDED'), false);
    assert.equal(isWalletInsufficientBalanceCode('BILLING_PAST_DUE'), false);
    assert.equal(isWalletInsufficientBalanceCode('SIGNUP_GRANT_EXHAUSTED'), false);
    assert.equal(
      hasSpendableWalletBalance({ plan: 'plus', mediaEntitlement: 'included', hasBalance: true, hasWalletBalance: false }),
      false,
    );
    assert.equal(
      hasSpendableWalletBalance({ plan: 'free', mediaEntitlement: 'not-included', hasBalance: true, hasWalletBalance: true }),
      false,
    );
    assert.equal(
      isWalletBalanceDepleted({ plan: 'plus', mediaEntitlement: 'included', hasBalance: true, hasWalletBalance: false }),
      true,
    );
    assert.equal(
      isBalanceRefusal(new GatewayError('insufficient_balance', 'out of credits', { status: 402, retryable: false })),
      true,
    );
  });

  it('sends strict 4-field payloads with only x-opengame-service-token and elects a single cleared winner across pods', async () => {
    const sharedRedis = createSharedRecoveryRedis();
    const sent: Array<{ url: string; headers: Record<string, string>; body: McpRecoveryEvent }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      sent.push({
        url: String(input),
        headers: Object.fromEntries(headers.entries()),
        body: JSON.parse(String(init?.body)) as McpRecoveryEvent,
      });
      return new Response(null, { status: 204 });
    };

    let clockMs = 1_750_000_000_000;
    const podA = new McpRecoveryReporter({
      baseUrl: 'http://amr-api.internal:18080/',
      serviceToken: 'opengame-service-token-1234567890abcdef',
      redis: sharedRedis,
      fetcher,
      now: () => clockMs,
      retryDelaysMs: [0, 0, 0],
    });
    const podB = new McpRecoveryReporter({
      baseUrl: 'http://amr-api.internal:18080',
      serviceToken: 'opengame-service-token-1234567890abcdef',
      redis: sharedRedis,
      fetcher,
      now: () => clockMs,
      retryDelaysMs: [0, 0, 0],
    });

    // Initial block on Pod A; duplicate block on Pod B in the same round is suppressed.
    const firstBlocked = await podA.reportBlocked('ws_amr_a', clockMs);
    const dupBlocked = await podB.reportBlocked('ws_amr_a', clockMs + 500);
    assert.ok(firstBlocked);
    assert.equal(dupBlocked, null);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, 'http://amr-api.internal:18080/api/internal/billing/mcp-recovery');
    assert.deepEqual(Object.keys(sent[0]!.body).sort(), ['observedAtMs', 'outcome', 'recoveryId', 'workspaceId']);
    assert.equal(sent[0]!.headers['x-opengame-service-token'], 'opengame-service-token-1234567890abcdef');
    assert.equal(sent[0]!.headers['x-opentv-pilot-service-token'], undefined);
    assert.equal(sent[0]!.headers.authorization, undefined);

    // Workspace B recharge never clears Workspace A.
    const wsBClear = await podB.reportClearedIfBlocked('ws_amr_b', clockMs + 1000);
    assert.equal(wsBClear, null);
    assert.equal(await podA.hasActiveBlockedRound('ws_amr_a'), true);

    // Confirmed erroneous still_402 reported once per round.
    clockMs += 2_000;
    const denied1 = await podB.reportStill402('ws_amr_a', clockMs);
    const denied2 = await podA.reportStill402('ws_amr_a', clockMs + 100);
    assert.ok(denied1);
    assert.equal(denied1.recoveryId, firstBlocked.recoveryId);
    assert.equal(denied2, null);

    // Racing non-charging probes across Pod A (t+5s) and Pod B (t+36s): strictly ONE cleared winner with first timestamp.
    clockMs += 3_000;
    const firstClearAt = clockMs;
    const [resA, resB] = await Promise.all([
      podA.reportCleared('ws_amr_a', firstClearAt),
      podB.reportCleared('ws_amr_a', firstClearAt + 31_000),
    ]);
    const winners = [resA, resB].filter((item): item is McpRecoveryEvent => item !== null);
    assert.equal(winners.length, 1);
    assert.equal(winners[0]!.recoveryId, firstBlocked.recoveryId);
    assert.equal(winners[0]!.observedAtMs, firstClearAt);
    assert.equal(winners[0]!.outcome, 'cleared');

    // Subsequent probe after clearance emits nothing.
    assert.equal(await podB.reportCleared('ws_amr_a', firstClearAt + 35_000), null);
    assert.equal(sent.length, 3);
    assert.deepEqual(
      sent.map((item) => item.body.outcome),
      ['blocked', 'still_402', 'cleared'],
    );
  });

  it('fails fast on 400/401, retries 503 up to 3 times preserving exact observedAtMs and recoveryId, and stops once stale', async () => {
    let clockMs = 1_750_000_000_000;
    const recoveryId = randomUUID();
    const attempts: McpRecoveryEvent[] = [];

    // 400 and 401 never retry.
    for (const status of [400, 401]) {
      let calls = 0;
      const reporter = new McpRecoveryReporter({
        baseUrl: 'http://amr-api.internal:18080',
        serviceToken: 'opengame-service-token-1234567890abcdef',
        fetcher: async () => {
          calls += 1;
          return new Response(null, { status });
        },
        now: () => clockMs,
        retryDelaysMs: [1, 1, 1],
      });
      const ok = await reporter.sendEvent({
        workspaceId: 'ws_amr_failfast',
        recoveryId,
        observedAtMs: clockMs,
        outcome: 'blocked',
      });
      assert.equal(ok, false);
      assert.equal(calls, 1);
    }

    // 503 retries and preserves identical observedAtMs & recoveryId across all attempts.
    let callCount = 0;
    const retryReporter = new McpRecoveryReporter({
      baseUrl: 'http://amr-api.internal:18080',
      serviceToken: 'opengame-service-token-1234567890abcdef',
      fetcher: async (_url, init) => {
        callCount += 1;
        attempts.push(JSON.parse(String(init?.body)) as McpRecoveryEvent);
        clockMs += 500;
        return new Response(null, { status: callCount < 3 ? 503 : 204 });
      },
      now: () => clockMs,
      retryDelaysMs: [0, 0, 0],
    });
    const initialObservedAt = clockMs;
    const delivered = await retryReporter.sendEvent({
      workspaceId: 'ws_amr_retry',
      recoveryId,
      observedAtMs: initialObservedAt,
      outcome: 'cleared',
    });
    assert.equal(delivered, true);
    assert.equal(attempts.length, 3);
    assert.deepEqual(
      attempts.map((a) => [a.recoveryId, a.observedAtMs, a.outcome]),
      [
        [recoveryId, initialObservedAt, 'cleared'],
        [recoveryId, initialObservedAt, 'cleared'],
        [recoveryId, initialObservedAt, 'cleared'],
      ],
    );

    // Late report from prior round A can still be delivered after round B without mutating recoveryId/observedAtMs.
    const outOfOrder: McpRecoveryEvent[] = [];
    const lateReporter = new McpRecoveryReporter({
      baseUrl: 'http://amr-api.internal:18080',
      serviceToken: 'opengame-service-token-1234567890abcdef',
      fetcher: async (_url, init) => {
        outOfOrder.push(JSON.parse(String(init?.body)) as McpRecoveryEvent);
        return new Response(null, { status: 204 });
      },
      now: () => clockMs,
    });
    const roundAId = randomUUID();
    const roundBId = randomUUID();
    assert.equal(
      await lateReporter.sendEvent({ workspaceId: 'ws_amr_order', recoveryId: roundBId, observedAtMs: clockMs - 5_000, outcome: 'blocked' }),
      true,
    );
    assert.equal(
      await lateReporter.sendEvent({ workspaceId: 'ws_amr_order', recoveryId: roundAId, observedAtMs: clockMs - 15_000, outcome: 'blocked' }),
      true,
    );
    assert.equal(outOfOrder[0]!.recoveryId, roundBId);
    assert.equal(outOfOrder[1]!.recoveryId, roundAId);
    assert.equal(outOfOrder[1]!.observedAtMs, clockMs - 15_000);
  });

  it('synchronizes the 60s workspace balance circuit and disables reporting cleanly when service token is absent', async () => {
    const now = 1_750_000_000_000;
    await tripMediaBalanceCircuit('ws-local-1', { now, ttlMs: 60_000 });
    assert.equal(await isMediaBalanceCircuitOpen('ws-local-1', { now: now + 30_000 }), true);
    assert.equal(await isMediaBalanceCircuitOpen('ws-local-1', { now: now + 61_000 }), false);
    await tripMediaBalanceCircuit('ws-local-1', { now, ttlMs: 60_000 });
    await clearMediaBalanceCircuit('ws-local-1');
    assert.equal(await isMediaBalanceCircuitOpen('ws-local-1', { now: now + 1_000 }), false);

    assert.equal(
      mcpRecoveryReporterFromConfig({
        AMR_API_INTERNAL_URL: undefined,
        OPENGAME_INTERNAL_API_TOKEN: 'opengame-service-token-1234567890abcdef',
      }),
      undefined,
    );
    assert.equal(
      mcpRecoveryReporterFromConfig({
        AMR_API_INTERNAL_URL: 'http://amr-api.internal:18080',
        OPENGAME_INTERNAL_API_TOKEN: undefined,
      }),
      undefined,
    );
    assert.ok(
      mcpRecoveryReporterFromConfig({
        AMR_API_INTERNAL_URL: 'http://amr-api.internal:18080',
        OPENGAME_INTERNAL_API_TOKEN: 'opengame-service-token-1234567890abcdef',
      }),
    );
  });

  it('tolerates minor cross-pod clock skew on cleared, ignores stale pre-recharge jobs, and drains detached reports', async () => {
    const sharedRedis = createSharedRecoveryRedis();
    const sent: McpRecoveryEvent[] = [];
    let clockMs = 1_750_000_200_000;
    const reporter = new McpRecoveryReporter({
      baseUrl: 'http://amr-api.internal:18080',
      serviceToken: 'opengame-service-token-1234567890abcdef',
      redis: sharedRedis,
      fetcher: async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)) as McpRecoveryEvent);
        return new Response(null, { status: 204 });
      },
      now: () => clockMs,
      retryDelaysMs: [0],
    });

    const blocked = await reporter.reportBlocked('ws_skew', clockMs);
    assert.ok(blocked);
    // Stale job created before blockedAtMs cannot fire still_402.
    assert.equal(await reporter.reportStill402('ws_skew', clockMs + 500, { jobCreatedAtMs: clockMs - 5_000 }), null);
    // Cross-pod cleared timestamp 200ms behind blockedAtMs (within <=1s skew) still succeeds and clamps to blockedAtMs.
    const cleared = await reporter.reportCleared('ws_skew', clockMs - 200, { detachDelivery: true });
    assert.ok(cleared);
    assert.equal(cleared.observedAtMs, clockMs);
    await reporter.drain(1_000);
    // Stale job created before clearedAtMs (beyond <=1s NTP skew tolerance) cannot reopen a new blocked round.
    assert.equal(await reporter.reportBlocked('ws_skew', clockMs + 2_000, { jobCreatedAtMs: clockMs - 2_000 }), null);
    assert.deepEqual(sent.map((e) => e.outcome), ['blocked', 'cleared']);
  });

  it('reports blocked and verified still_402 from async media-generate workers while excluding signup-grant and post-debt refusals', async () => {
    const sharedRedis = createSharedRecoveryRedis();
    const reported: McpRecoveryEvent[] = [];
    let clockMs = Date.now();
    const mcpRecovery = new McpRecoveryReporter({
      baseUrl: 'http://amr-api.internal:18080',
      serviceToken: 'opengame-service-token-1234567890abcdef',
      redis: sharedRedis,
      fetcher: async (_url, init) => {
        reported.push(JSON.parse(String(init?.body)) as McpRecoveryEvent);
        return new Response(null, { status: 204 });
      },
      now: () => clockMs,
      retryDelaysMs: [0],
    });

    const runWorkerRejection = async (opts: {
      requireSignupGrant?: boolean;
      hasBalanceAfterCheck: boolean;
      externalWorkspaceId?: string;
      caller?: 'external_client' | 'user';
      errorCode?: string;
      createdAtMs?: number;
    }) => {
      const storage = new InMemoryStorage();
      const jobRow = {
        id: JID_A,
        workspaceId: WID_A,
        projectId: null,
        kind: 'media_generate',
        state: 'running',
        stage: 'queued',
        claimToken: 'claim',
        remoteId: null,
        requestId: randomUUID(),
        createdAt: new Date(opts.createdAtMs ?? clockMs),
        inputPayload: {
          ...(opts.requireSignupGrant ? { requireSignupGrant: true } : {}),
          caller: opts.caller ?? 'external_client',
          modality: 'image',
          mode: 'text-to-image',
          modelId: 'seedream-5.0',
          prompt: 'hello world',
          parameters: {},
          assetName: 'test',
          references: [],
          externalWorkspaceId: opts.externalWorkspaceId ?? 'ws_amr_worker_1',
          appUserId: 'usr_amr_1',
          attemptNo: 1,
        },
      };
      const db = createFakeDb({
        selectQueue: [[{ id: WID_A, externalWorkspaceId: opts.externalWorkspaceId ?? 'ws_amr_worker_1', workspaceType: 'personal' }]],
        onUpdate: () => [jobRow],
      });
      const gateway: PlatformModelGateway = {
        providerId: 'opendesign',
        listMediaModels: async () => [],
        getBillingSummary: async () => ({
          plan: 'plus',
          mediaEntitlement: 'included',
          hasBalance: opts.hasBalanceAfterCheck,
          hasWalletBalance: opts.hasBalanceAfterCheck,
          balanceUsd: opts.hasBalanceAfterCheck ? '10.00' : '0.00',
          walletBalanceUsd: opts.hasBalanceAfterCheck ? '10.00' : '0.00',
        }),
        uploadReference: async () => ({ remoteAssetId: 'ref-1' }),
        submitTask: async () => {
          throw new GatewayError(opts.errorCode ?? 'insufficient_balance', 'Insufficient balance', { status: 402, retryable: false });
        },
        pollTask: async () => ({ remoteTaskId: 'r-1', status: 'failed' }),
        downloadOutput: async () => new ReadableStream(),
      };

      await assert.rejects(
        () =>
          processMediaGenerateJob(
            {
              db,
              storage,
              eventBus: { publish: async () => 1, subscribe: async () => async () => {} },
              logger: createLogger({ level: 'error' }),
              workerId: 'worker-test-1',
              gateway,
              mcpRecovery,
            },
            'generate_media',
            { jobId: JID_A, workspaceId: WID_A },
          ),
        /Insufficient balance/,
      );
    };

    // 1. Signup-grant-only, non-MCP (Studio web), and quota/past-due 402s never emit MCP recovery events.
    await runWorkerRejection({ requireSignupGrant: true, hasBalanceAfterCheck: false });
    await runWorkerRejection({ errorCode: 'QUOTA_EXCEEDED', hasBalanceAfterCheck: true });
    await runWorkerRejection({ errorCode: 'BILLING_PAST_DUE', hasBalanceAfterCheck: true });
    await runWorkerRejection({ caller: 'user', hasBalanceAfterCheck: false });
    assert.equal(reported.length, 0);
    await clearMediaBalanceCircuit(WID_A);
    assert.equal(await isMediaBalanceCircuitOpen(WID_A), false);

    // 2. First external MCP wallet 402 trips the circuit and emits `blocked`.
    await runWorkerRejection({ hasBalanceAfterCheck: false });
    assert.equal(reported.length, 1);
    assert.equal(reported[0]!.outcome, 'blocked');
    assert.equal(reported[0]!.workspaceId, 'ws_amr_worker_1');
    assert.equal(await isMediaBalanceCircuitOpen(WID_A), true);

    // 3. Stale pre-recharge job (created before blockedAtMs) cannot trigger `still_402` even after recharge.
    clockMs += 1_000;
    await runWorkerRejection({ hasBalanceAfterCheck: true, createdAtMs: clockMs - 10_000 });
    assert.equal(reported.length, 1);

    // 4. New job when balance is still <= 0 (e.g. post-debt insufficient balance) does NOT emit `still_402`.
    clockMs += 1_000;
    await runWorkerRejection({ hasBalanceAfterCheck: false, createdAtMs: clockMs });
    assert.equal(reported.length, 1);

    // 5. New post-block job when non-charging wallet balance check confirms positive balance emits `still_402` once.
    clockMs += 1_000;
    await runWorkerRejection({ hasBalanceAfterCheck: true, createdAtMs: clockMs });
    assert.equal(reported.length, 2);
    assert.equal(reported[1]!.outcome, 'still_402');
    assert.equal(reported[1]!.recoveryId, reported[0]!.recoveryId);

    // 6. Duplicate erroneous 402 in the same round is deduplicated.
    clockMs += 1_000;
    await runWorkerRejection({ hasBalanceAfterCheck: true, createdAtMs: clockMs });
    assert.equal(reported.length, 2);
  });

  it('applies clock-skew tolerance to stale-job checks and rejects pre-clear blocked events after clear', async () => {
    const sent: McpRecoveryEvent[] = [];
    let nowMs = 1_750_000_000_000;
    let idSeq = 0;
    const ids = [
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
    ];
    const reporter = new McpRecoveryReporter({
      baseUrl: 'http://amr-api.internal.svc.cluster.local:18080',
      serviceToken: 'svc-token',
      now: () => nowMs,
      randomId: () => ids[idSeq++] ?? 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3',
      fetcher: async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)) as McpRecoveryEvent);
        return new Response(null, { status: 204 });
      },
    });

    const blocked = await reporter.reportBlocked('ws_skew_1', nowMs);
    assert.equal(blocked?.recoveryId, ids[0]);

    // A job created 500ms before blockedAtMs (within 1s NTP skew tolerance) is NOT treated as stale.
    assert.equal(await reporter.isStaleJobForRound('ws_skew_1', nowMs - 500), false);
    // A job created 1,500ms before blockedAtMs (beyond 1s skew tolerance) IS stale and ignored.
    assert.equal(await reporter.isStaleJobForRound('ws_skew_1', nowMs - 1_500), true);
    assert.equal(await reporter.reportStill402('ws_skew_1', nowMs + 200, { jobCreatedAtMs: nowMs - 1_500 }), null);
    assert.equal(sent.length, 1);

    // Within-skew job can still report still_402 once.
    const still = await reporter.reportStill402('ws_skew_1', nowMs + 300, { jobCreatedAtMs: nowMs - 500 });
    assert.equal(still?.outcome, 'still_402');
    assert.equal(sent.length, 2);

    // Clear the round at T + 2000ms.
    const clearedAt = nowMs + 2_000;
    nowMs = clearedAt;
    const cleared = await reporter.reportCleared('ws_skew_1', clearedAt);
    assert.equal(cleared?.outcome, 'cleared');
    assert.equal(sent.length, 3);

    // Delayed pre-clear blocked events (both >1s before clear and <1s before clear) must NOT reopen a round.
    assert.equal(await reporter.reportBlocked('ws_skew_1', clearedAt - 1_500), null);
    assert.equal(await reporter.reportBlocked('ws_skew_1', clearedAt - 200), null);
    assert.equal(await reporter.reportBlocked('ws_skew_1', clearedAt), null);
    assert.equal(sent.length, 3);

    // A brand-new post-clear balance refusal opens a fresh recoveryId.
    nowMs = clearedAt + 1_500;
    const nextRound = await reporter.reportBlocked('ws_skew_1', nowMs);
    assert.ok(nextRound);
    assert.notEqual(nextRound.recoveryId, blocked?.recoveryId);
    assert.equal(sent.length, 4);
  });

  it('relays worker-media recovery events through Redis outbox to API pods without worker AMR token', async () => {
    const kv = new Map<string, string>();
    const outbox: string[] = [];
    const subscribers = new Map<string, Set<(payload: unknown, channel: string) => void>>();

    const sharedRedis: McpRecoveryRedis = {
      get: async (key) => kv.get(key) ?? null,
      eval: async (_script, _numkeys, ...args) => {
        // Minimal JS mirror of TRANSITION_LUA blocked transition for relay end-to-end verification.
        const [key, event, newId, atRaw] = args as [string, string, string, number];
        if (event === 'blocked' && !kv.has(key)) {
          kv.set(key, JSON.stringify({ id: newId, blockedAtMs: Number(atRaw) }));
          return ['emit', newId, String(atRaw)];
        }
        return ['noop', '', '0'];
      },
      lpush: async (key, ...elements) => {
        assert.equal(key, MCP_RECOVERY_OUTBOX_KEY);
        outbox.unshift(...elements);
        return outbox.length;
      },
      ltrim: async (_key, start, stop) => {
        outbox.splice(stop + 1);
        if (start > 0) outbox.splice(0, start);
        return 'OK';
      },
      expire: async () => 1,
      rpop: async (key) => {
        assert.equal(key, MCP_RECOVERY_OUTBOX_KEY);
        return outbox.pop() ?? null;
      },
    };
    const sharedEventBus = {
      publish: async (channel: string, payload: unknown) => {
        const listeners = subscribers.get(channel);
        if (listeners) {
          for (const fn of listeners) fn(payload, channel);
        }
        return listeners?.size ?? 0;
      },
      subscribe: async (channel: string, listener: (payload: unknown, channel: string) => void) => {
        const set = subscribers.get(channel) ?? new Set();
        set.add(listener);
        subscribers.set(channel, set);
        return async () => {
          set.delete(listener);
        };
      },
    };

    const delivered: Array<{ url: string; token: string | null; body: McpRecoveryEvent }> = [];
    const nowMs = Date.now();
    const apiReporter = new McpRecoveryReporter({
      baseUrl: 'http://amr-api.internal.svc.cluster.local:18080',
      serviceToken: 'api-only-service-token',
      redis: sharedRedis,
      eventBus: sharedEventBus,
      now: () => nowMs,
      fetcher: async (url, init) => {
        const headers = new Headers(init?.headers);
        delivered.push({
          url: String(url),
          token: headers.get('x-opengame-service-token'),
          body: JSON.parse(String(init?.body)) as McpRecoveryEvent,
        });
        return new Response(null, { status: 204 });
      },
    });
    const workerRelay = mcpRecoveryRelayReporter({
      redis: sharedRedis,
      eventBus: sharedEventBus,
      now: () => nowMs,
      randomId: () => 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
    });

    const stopDrainer = await apiReporter.startOutboxDrainer({ eventBus: sharedEventBus, pollIntervalMs: 0 });
    try {
      assert.equal(subscribers.get(MCP_RECOVERY_OUTBOX_CHANNEL)?.size, 1);
      const emitted = await workerRelay.reportBlocked('ws_relay_1', nowMs);
      assert.equal(emitted?.recoveryId, 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4');
      // Wait for async outbox drainer delivery triggered by eventBus wake-up.
      await new Promise((resolve) => setTimeout(resolve, 20));
      await apiReporter.drain(2_000);
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0]!.url, 'http://amr-api.internal.svc.cluster.local:18080/api/internal/billing/mcp-recovery');
      assert.equal(delivered[0]!.token, 'api-only-service-token');
      assert.deepEqual(delivered[0]!.body, {
        workspaceId: 'ws_relay_1',
        recoveryId: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd4',
        observedAtMs: nowMs,
        outcome: 'blocked',
      });
      assert.equal(outbox.length, 0);
    } finally {
      await stopDrainer();
    }
  });
});
