import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import {
  createConcurrencyScheduler,
  createMediaClient,
  isMediaSdkError,
  MediaSdkError,
  type ConcurrencyLeaseAdapter,
} from '../src/index.ts';
import {
  DEFAULT_MAX_TRACKED_THROTTLE_LANES,
  type ScheduleRequeueInfo,
  type ScheduleRunContext,
  type SharedThrottleSnapshot,
  type ThrottleStateAdapter,
} from '../src/scheduler.ts';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function startServer(handler: http.RequestListener): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Unexpected address');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe('@opendesignai/media-sdk — concurrency queue, multi-tier limits & adaptive backpressure', () => {
  it('enforces tier limits, dynamic server limit override, and per-tenant scopeKey isolation', async () => {
    const scheduler = createConcurrencyScheduler({
      // Free defaults to 3, Pro defaults to 30; cap local burst at 5 unless overridden
      maxConcurrent: 5,
    });

    // Free user A saturates all 3 free-tier slots
    const freeGates = [deferred(), deferred(), deferred()];
    let freeActive = 0;
    let freePeak = 0;
    const freeTasks = [0, 1, 2, 3, 4].map(idx =>
      scheduler.run({ scopeKey: 'user-free', plan: 'free', modality: 'image' }, async () => {
        freeActive++;
        freePeak = Math.max(freePeak, freeActive);
        if (idx < 3) await freeGates[idx].promise;
        freeActive--;
        return `free-${idx}`;
      }),
    );

    // Give queue a tick to fill user-free's 3 slots (2 remaining queued)
    await new Promise(r => setTimeout(r, 20));
    assert.equal(scheduler.stats().activeByScope['user-free'], 3);
    assert.equal(scheduler.stats().queuedByScope['user-free'], 2);

    // Pro user B is completely isolated and runs IMMEDIATELY even while Free user A is full!
    const proResult = await scheduler.run(
      { scopeKey: 'user-pro', plan: 'pro', modality: 'image' },
      async () => 'pro-immediate',
    );
    assert.equal(proResult, 'pro-immediate');

    // Release Free user A's active slots and verify remaining 2 drain cleanly without ever exceeding 3
    for (const g of freeGates) g.resolve();
    const results = await Promise.all(freeTasks);
    assert.equal(results.length, 5);
    assert.equal(freePeak, 3);
    assert.equal(scheduler.stats().activeTotal, 0);
    assert.equal(scheduler.stats().queuedTotal, 0);
  });

  it('prefers live server-reported limit over plan table and respects priority + FIFO ordering', async () => {
    let dynamicServerLimit = 1;
    const scheduler = createConcurrencyScheduler({
      plan: 'pro',
      limit: () => dynamicServerLimit,
    });

    const gate = deferred();
    const order: string[] = [];

    const first = scheduler.run({ modality: 'video', priority: 0 }, async () => {
      order.push('first');
      await gate.promise;
    });
    await new Promise(r => setTimeout(r, 10));

    const low1 = scheduler.run({ modality: 'video', priority: 0 }, async () => {
      order.push('low1');
    });
    const high = scheduler.run({ modality: 'video', priority: 10 }, async () => {
      order.push('high');
    });
    const low2 = scheduler.run({ modality: 'video', priority: 0 }, async () => {
      order.push('low2');
    });

    gate.resolve();
    await Promise.all([first, low1, high, low2]);
    assert.deepEqual(order, ['first', 'high', 'low1', 'low2']);
    dynamicServerLimit = 4;
    assert.equal(scheduler.stats().activeTotal, 0);
  });

  it('enforces maxQueueDepth, AbortSignal cancellation in queue, and per-modality/per-model caps', async () => {
    const scheduler = createConcurrencyScheduler({
      maxConcurrent: 4,
      perModality: { video: 1 },
      maxQueueDepth: 2,
    });

    const hold = deferred();
    const running = scheduler.run({ modality: 'video', model: 'magi-2' }, () => hold.promise);
    await new Promise(r => setTimeout(r, 10));

    const ac = new AbortController();
    const queued1 = scheduler.run({ modality: 'video', model: 'magi-2', signal: ac.signal }, async () => 'q1');
    const queued2 = scheduler.run({ modality: 'video', model: 'magi-2' }, async () => 'q2');
    await new Promise(r => setTimeout(r, 10));

    // 3rd waiter exceeds maxQueueDepth=2 -> fast fail with queue_full
    await assert.rejects(
      () => scheduler.run({ modality: 'video', model: 'magi-2' }, async () => 'overflow'),
      err => isMediaSdkError(err) && err.code === 'queue_full' && err.retryable === true,
    );

    // Abort queued1 while waiting -> immediately rejects without leaking slots
    ac.abort();
    await assert.rejects(
      () => queued1,
      err => isMediaSdkError(err) && err.code === 'aborted',
    );

    hold.resolve();
    assert.equal(await queued2, 'q2');
    await running;
    assert.equal(scheduler.stats().activeTotal, 0);
    assert.equal(scheduler.stats().queuedTotal, 0);
  });

  it('applies AIMD backpressure & pre-taskId requeue on 429 busy, and NEVER requeues post-taskId', async () => {
    const scheduler = createConcurrencyScheduler({
      maxConcurrent: 4,
      baseBusyCooldownMs: 50,
      maxBusyCooldownMs: 200,
      maxBusyRequeues: 2,
    });

    // 1. Pre-taskId 429 -> cools down lane, requeues, and succeeds on attempt 2
    let preAttempts = 0;
    const preRes = await scheduler.run(
      { modality: 'video', hasSubmittedTask: () => false },
      async () => {
        preAttempts++;
        if (preAttempts === 1) {
          throw new MediaSdkError('Too many concurrent video jobs', {
            code: 'video_concurrency_limit_exceeded',
            source: 'api',
            status: 429,
            retryable: true,
            retryAfterMs: 60,
          });
        }
        return 'recovered-before-submit';
      },
    );
    assert.equal(preRes, 'recovered-before-submit');
    assert.equal(preAttempts, 2);

    // 2. Post-taskId busy error -> MUST NOT requeue (prevents duplicate billing!)
    let postAttempts = 0;
    await assert.rejects(
      () =>
        scheduler.run(
          { modality: 'video', hasSubmittedTask: () => true },
          async () => {
            postAttempts++;
            throw new MediaSdkError('Transient busy after taskId existed', {
              code: 'server_busy',
              source: 'api',
              status: 429,
              retryable: true,
            });
          },
        ),
      err => isMediaSdkError(err) && err.code === 'server_busy',
    );
    assert.equal(postAttempts, 1);
  });

  it('supports pluggable distributed ConcurrencyLeaseAdapter (e.g. Redis multi-instance locks)', async () => {
    let remoteSlotsInUse = 0;
    let leaseSeq = 0;
    const remoteMax = 2;

    const adapter: ConcurrencyLeaseAdapter = {
      async tryAcquire() {
        if (remoteSlotsInUse >= remoteMax) return null;
        remoteSlotsInUse++;
        const id = `redis-lease-${++leaseSeq}`;
        return {
          leaseId: id,
          async release() {
            remoteSlotsInUse--;
          },
        };
      },
    };

    const scheduler = createConcurrencyScheduler({
      maxConcurrent: 10,
      leaseAdapter: adapter,
      leasePollIntervalMs: 25,
    });

    let active = 0;
    let peak = 0;
    const jobs = [0, 1, 2, 3].map(i =>
      scheduler.run({ scopeKey: 'tenant-1', modality: 'image' }, async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise(r => setTimeout(r, 40));
        active--;
        return i;
      }),
    );

    const out = await Promise.all(jobs);
    assert.deepEqual(out, [0, 1, 2, 3]);
    assert.equal(peak, 2, 'external leaseAdapter must cap effective concurrency to 2');
    assert.equal(remoteSlotsInUse, 0);
  });

  it('integrates seamlessly into createMediaClient while leaving resume/getTask unblocked', async () => {
    let inflightSubmits = 0;
    let maxInflightSubmits = 0;
    let taskSeq = 0;
    const finishTask = new Map<string, ReturnType<typeof deferred>>();

    const { server, baseUrl } = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', baseUrl);
      if (req.method === 'POST' && url.pathname === '/api/v1/media/images/generations') {
        const id = `mit_q_${++taskSeq}`;
        inflightSubmits++;
        maxInflightSubmits = Math.max(maxInflightSubmits, inflightSubmits);
        finishTask.set(id, deferred());
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ task_id: id, status: 'queued' }));
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/v1/media/images/tasks/')) {
        const id = url.pathname.split('/').pop()!;
        const done = id === 'mit_existing_resume' || !finishTask.has(id);
        if (done) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              task_id: id,
              status: 'succeeded',
              model: 'gpt-image-2',
              assets: [{ url: `${baseUrl}/cdn/${id}.png`, mime_type: 'image/png' }],
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ task_id: id, status: 'running', model: 'gpt-image-2' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const queuedEvents: number[] = [];
      const client = createMediaClient({
        auth: 'sk_test',
        baseUrl,
        allowPrivateUrls: true,
        pollIntervalMs: 50,
        concurrency: { maxConcurrent: 2, plan: 'pro' },
        onProgress: ev => {
          if (ev.phase === 'queued_locally' && ev.queuePosition !== undefined) {
            queuedEvents.push(ev.queuePosition);
          }
        },
      });

      assert.equal(client.config.concurrencyEnabled, true);
      assert.ok(client.scheduler);

      // Launch 4 concurrent generates -> only 2 run simultaneously, 2 queue locally
      const p1 = client.images.generate({ model: 'gpt-image-2', prompt: 'one' });
      const p2 = client.images.generate({ model: 'gpt-image-2', prompt: 'two' });
      const p3 = client.images.generate({ model: 'gpt-image-2', prompt: 'three' });
      const p4 = client.images.generate({ model: 'gpt-image-2', prompt: 'four' });

      await new Promise(r => setTimeout(r, 80));
      assert.equal(client.scheduler.stats().activeTotal, 2);
      assert.equal(client.scheduler.stats().queuedTotal, 2);
      assert.ok(queuedEvents.length >= 2);

      // Meanwhile, `images.resume()` MUST NOT block behind the full queue!
      const resumed = await client.images.resume('mit_existing_resume');
      assert.equal(resumed.status, 'succeeded');

      // Complete running tasks one batch at a time
      const finishAll = setInterval(() => {
        for (const [id] of [...finishTask.entries()]) {
          finishTask.delete(id);
          inflightSubmits = Math.max(0, inflightSubmits - 1);
        }
      }, 60);

      try {
        const results = await Promise.all([p1, p2, p3, p4]);
        assert.equal(results.length, 4);
        assert.equal(maxInflightSubmits, 2);
        assert.equal(client.scheduler.stats().activeTotal, 0);
        assert.equal(client.scheduler.stats().queuedTotal, 0);
      } finally {
        clearInterval(finishAll);
      }
    } finally {
      server.close();
    }
  });

  it('emits credential-free structured onTelemetry metrics for host v2 tracking without letting callback errors abort tasks', async () => {
    const events: import('../src/index.ts').MediaTelemetryEvent[] = [];
    const { server, baseUrl } = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', baseUrl);
      if (req.method === 'POST' && url.pathname === '/api/v1/media/images/generations') {
        const chunks: Buffer[] = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (body.size === 'BAD_SIZE') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                error: 'invalid_request',
                issues: [{ path: 'size', message: 'unsupported size' }],
              }),
            );
            return;
          }
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ task_id: 'mit_tel_1', status: 'queued' }));
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/media/images/tasks/mit_tel_1') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            task_id: 'mit_tel_1',
            status: 'succeeded',
            model: 'gpt-image-2',
            request_id: 'req_tel_1',
            assets: [{ url: `${baseUrl}/cdn/out.png`, mime_type: 'image/png' }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const client = createMediaClient({
        auth: 'sk_super_secret_token',
        baseUrl,
        allowPrivateUrls: true,
        pollIntervalMs: 20,
        onTelemetry: ev => {
          events.push(ev);
          // Deliberately throw to confirm host telemetry bugs never break paid generations
          throw new Error('simulated host tracker crash');
        },
      });

      const ok = await client.images.generate({
        model: 'gpt-image-2',
        prompt: 'PRIVATE_USER_PROMPT_MUST_NOT_LEAK',
        scopeKey: 'u_42',
        plan: 'pro',
      });
      assert.equal(ok.taskId, 'mit_tel_1');

      await assert.rejects(() =>
        client.images.generate({
          model: 'gpt-image-2',
          prompt: 'ANOTHER_PRIVATE_PROMPT',
          size: 'BAD_SIZE',
          scopeKey: 'u_42',
          plan: 'pro',
        }),
      );

      assert.equal(events.length, 3);
      assert.equal(events[0].event, 'task_submitted');
      assert.equal(events[0].taskId, 'mit_tel_1');
      assert.equal(events[0].hasRemoteTaskId, true);

      assert.equal(events[1].event, 'task_finished');
      assert.equal(events[1].outcome, 'succeeded');
      assert.equal(events[1].assetCount, 1);
      assert.equal(events[1].requestId, 'req_tel_1');
      assert.equal(events[1].remoteTerminal, true);
      assert.ok(events[1].endToEndMs >= 0);

      assert.equal(events[2].event, 'task_finished');
      assert.equal(events[2].outcome, 'failed');
      assert.equal(events[2].failurePhase, 'submit');
      assert.equal(events[2].httpStatus, 400);
      assert.equal(events[2].errorCode, 'invalid_request');
      assert.equal(events[2].invalidParam, 'size');

      // Verify zero prompts or credentials ever appear anywhere in telemetry payloads
      const serialized = JSON.stringify(events);
      assert.ok(!serialized.includes('PRIVATE_USER_PROMPT'));
      assert.ok(!serialized.includes('sk_super_secret_token'));
    } finally {
      server.close();
    }
  });

  it('P0-3: async leaseAdapter.tryAcquire never drops mid-await wakeups or corrupts live active counts', async () => {
    // Part 1: Lost-wakeup deadlock regression — release() fires while pump() is awaiting another scope's tryAcquire
    const scopeBEnteredTryAcquire = deferred();
    const scopeBReleaseTryAcquire = deferred();
    const scopeA1Started = deferred();
    const scopeA1Finish = deferred();
    const scopeA1LeaseReleased = deferred();
    let leaseSeq = 0;

    const adapter: ConcurrencyLeaseAdapter = {
      async tryAcquire(req) {
        if (req.scopeKey === 'scope-b') {
          scopeBEnteredTryAcquire.resolve();
          await scopeBReleaseTryAcquire.promise;
        }
        const id = `lease-${++leaseSeq}`;
        return {
          leaseId: id,
          async release() {
            if (req.scopeKey === 'scope-a' && id === 'lease-1') {
              scopeA1LeaseReleased.resolve();
            }
          },
        };
      },
    };

    const scheduler = createConcurrencyScheduler({
      maxConcurrent: 1,
      leaseAdapter: adapter,
      // Intentionally huge poll interval so a dropped wakeup cannot be masked by polling
      leasePollIntervalMs: 30_000,
    });

    const taskA1 = scheduler.run({ scopeKey: 'scope-a', modality: 'image' }, async () => {
      scopeA1Started.resolve();
      await scopeA1Finish.promise;
      return 'a1';
    });
    await scopeA1Started.promise;

    // Queue taskA2 ahead of taskB so pump() skips taskA2 (scope-a full) then awaits taskB's tryAcquire
    const taskA2 = scheduler.run({ scopeKey: 'scope-a', modality: 'image', priority: 10 }, async () => 'a2');
    await new Promise(r => setTimeout(r, 5));
    const taskB = scheduler.run({ scopeKey: 'scope-b', modality: 'image', priority: 0 }, async () => 'b1');

    // Wait until pump() is strictly suspended inside scope-b's tryAcquire
    await scopeBEnteredTryAcquire.promise;

    // Release scope-a's slot MID-tryAcquire -> release() calls pump() while pumping === true
    scopeA1Finish.resolve();
    assert.equal(await taskA1, 'a1');
    await scopeA1LeaseReleased.promise;

    // Resume scope-b's tryAcquire; pumpDirty must trigger another pass immediately for taskA2
    scopeBReleaseTryAcquire.resolve();

    const completed = await Promise.race([
      Promise.all([taskA2, taskB]),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Deadlock: taskA2 lost its wakeup during async tryAcquire')), 500),
      ),
    ]);
    assert.deepEqual(completed, ['a2', 'b1']);
    assert.equal(scheduler.stats().activeTotal, 0);
    assert.equal(scheduler.stats().queuedTotal, 0);

    // Part 2: Same-scope release mid-tryAcquire must NOT overwrite live active count with stale +1
    const c1Started = deferred();
    const c1Finish = deferred();
    const c2EnteredTryAcquire = deferred();
    const c2ReleaseTryAcquire = deferred();
    const c2Started = deferred();
    const c2Finish = deferred();
    let cTryCount = 0;

    const sameScopeScheduler = createConcurrencyScheduler({
      maxConcurrent: 2,
      leaseAdapter: {
        async tryAcquire() {
          cTryCount++;
          if (cTryCount === 2) {
            c2EnteredTryAcquire.resolve();
            await c2ReleaseTryAcquire.promise;
          }
          return { leaseId: `c-lease-${cTryCount}`, release() {} };
        },
      },
    });

    const c1 = sameScopeScheduler.run({ scopeKey: 'scope-c', modality: 'image' }, async () => {
      c1Started.resolve();
      await c1Finish.promise;
      return 'c1';
    });
    await c1Started.promise;

    const c2 = sameScopeScheduler.run({ scopeKey: 'scope-c', modality: 'image' }, async () => {
      c2Started.resolve();
      await c2Finish.promise;
      return 'c2';
    });
    await c2EnteredTryAcquire.promise;

    // Finish c1 while c2 is mid-tryAcquire (scopeActive drops 1 -> 0)
    c1Finish.resolve();
    assert.equal(await c1, 'c1');
    assert.equal(sameScopeScheduler.stats().activeByScope['scope-c'], undefined);

    c2ReleaseTryAcquire.resolve();
    await c2Started.promise;
    // Must be 1 (live 0 + 1), NOT corrupted 2 (stale 1 + 1)!
    assert.equal(sameScopeScheduler.stats().activeByScope['scope-c'], 1);

    c2Finish.resolve();
    assert.equal(await c2, 'c2');
    assert.equal(sameScopeScheduler.stats().activeTotal, 0);
  });

  it('P0-3: schedulePump preempts a 30s cooldown timer when a shorter ~50ms lease poll or cooldown arrives', async () => {
    // Part 1: 30s cooldown followed by 50ms lease poll
    let fastAttempts = 0;
    const leaseScheduler = createConcurrencyScheduler({
      maxConcurrent: 2,
      baseBusyCooldownMs: 30_000,
      maxBusyCooldownMs: 30_000,
      leasePollIntervalMs: 50,
      leaseAdapter: {
        async tryAcquire(req) {
          if (req.scopeKey === 'scope-fast') {
            fastAttempts++;
            if (fastAttempts === 1) return null; // triggers 50ms schedulePump
          }
          return { leaseId: `l-${req.scopeKey}-${fastAttempts}`, release() {} };
        },
      },
    });

    const slowAc = new AbortController();
    leaseScheduler.recordBusy('scope-slow', 'video', 30_000);
    const slowTask = leaseScheduler.run(
      { scopeKey: 'scope-slow', modality: 'video', signal: slowAc.signal },
      async () => 'slow',
    );
    await new Promise(r => setTimeout(r, 15));
    assert.equal(leaseScheduler.stats().queuedByScope['scope-slow'], 1);

    const t0 = Date.now();
    const fastResult = await Promise.race([
      leaseScheduler.run({ scopeKey: 'scope-fast', modality: 'image' }, async () => 'fast-lease-ok'),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('schedulePump failed to preempt 30s timer for 50ms lease poll')), 500),
      ),
    ]);
    const elapsedLeaseMs = Date.now() - t0;
    assert.equal(fastResult, 'fast-lease-ok');
    assert.equal(fastAttempts, 2);
    assert.ok(elapsedLeaseMs < 500, `expected <500ms, got ${elapsedLeaseMs}ms`);

    slowAc.abort();
    await assert.rejects(() => slowTask, err => isMediaSdkError(err) && err.code === 'aborted');
    assert.equal(leaseScheduler.stats().activeTotal, 0);
    assert.equal(leaseScheduler.stats().queuedTotal, 0);

    // Part 2: 30s cooldown followed by 50ms cooldown on another scope
    const cooldownScheduler = createConcurrencyScheduler({
      maxConcurrent: 2,
      baseBusyCooldownMs: 50,
      maxBusyCooldownMs: 30_000,
    });

    const slowAc2 = new AbortController();
    cooldownScheduler.recordBusy('scope-slow-2', 'video', 30_000);
    const slowTask2 = cooldownScheduler.run(
      { scopeKey: 'scope-slow-2', modality: 'video', signal: slowAc2.signal },
      async () => 'slow2',
    );
    await new Promise(r => setTimeout(r, 15));

    const t1 = Date.now();
    cooldownScheduler.recordBusy('scope-fast-2', 'image', 50);
    const fastCooldownResult = await Promise.race([
      cooldownScheduler.run({ scopeKey: 'scope-fast-2', modality: 'image' }, async () => 'fast-cooldown-ok'),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('schedulePump failed to preempt 30s timer for 50ms cooldown')), 500),
      ),
    ]);
    const elapsedCooldownMs = Date.now() - t1;
    assert.equal(fastCooldownResult, 'fast-cooldown-ok');
    assert.ok(elapsedCooldownMs < 500, `expected <500ms, got ${elapsedCooldownMs}ms`);

    slowAc2.abort();
    await assert.rejects(() => slowTask2, err => isMediaSdkError(err) && err.code === 'aborted');
    assert.equal(cooldownScheduler.stats().activeTotal, 0);
    assert.equal(cooldownScheduler.stats().queuedTotal, 0);
  });

  it('P1-5: throttles Map stays strictly bounded (<= maxTrackedThrottleLanes) and evicts expired idle lanes', () => {
    assert.equal(DEFAULT_MAX_TRACKED_THROTTLE_LANES, 4096);

    // Default cap (4096) under 6,000 unique multi-tenant scopeKeys
    let fakeNow = 10_000;
    const defaultBounded = createConcurrencyScheduler({
      baseBusyCooldownMs: 1_000,
      laneThrottleIdleTtlMs: 60_000,
      now: () => fakeNow,
    });

    for (let i = 0; i < 6_000; i++) {
      defaultBounded.recordBusy(`tenant-${i}`, 'image');
    }
    const defaultLanes = defaultBounded.stats().throttledLanes;
    assert.equal(defaultLanes.length, DEFAULT_MAX_TRACKED_THROTTLE_LANES);
    assert.ok(!defaultLanes.some(l => l.lane === 'tenant-0::image'), 'oldest LRU lane should have been evicted');
    assert.ok(defaultLanes.some(l => l.lane === 'tenant-5999::image'), 'newest lane should be retained');

    // Custom cap + LRU touch retention + TTL idle sweep eviction
    let clock = 50_000;
    const smallBounded = createConcurrencyScheduler({
      maxTrackedThrottleLanes: 64,
      baseBusyCooldownMs: 100,
      laneThrottleIdleTtlMs: 1_000,
      now: () => clock,
    });

    for (let i = 0; i < 500; i++) {
      smallBounded.recordBusy(`u-${i}`, 'video');
    }
    assert.equal(smallBounded.stats().throttledLanes.length, 64);

    // Advance clock past cooldown (100ms) + idle TTL (1000ms) -> new touch sweeps all expired lanes
    clock += 2_000;
    smallBounded.recordBusy('fresh-tenant', 'video');
    const afterSweep = smallBounded.stats().throttledLanes;
    assert.equal(afterSweep.length, 1);
    assert.equal(afterSweep[0].lane, 'fresh-tenant::video');

    // Advance past TTL again and trigger only healthy traffic -> recordSuccess sweeps expired lanes too
    clock += 2_000;
    smallBounded.recordSuccess('healthy-tenant', 'video');
    assert.equal(smallBounded.stats().throttledLanes.length, 0);
  });

  it('P1-5: concurrent callers with async onProgress strictly enforce maxQueueDepth, distinct queuePositions, and safe error/abort cleanup', async () => {
    const scheduler = createConcurrencyScheduler({
      maxConcurrent: 1,
      maxQueueDepth: 3,
    });

    const activeStarted = deferred();
    const activeGate = deferred();
    const activeTask = scheduler.run({ scopeKey: 'race-scope', modality: 'image' }, async () => {
      activeStarted.resolve();
      await activeGate.promise;
      return 'active';
    });
    await activeStarted.promise;

    const observedPositions: number[] = [];
    const observedDepths: number[] = [];

    // Launch 6 concurrent callers simultaneously with a slow async onProgress
    const settledPromise = Promise.allSettled(
      [0, 1, 2, 3, 4, 5].map(idx =>
        scheduler.run(
          {
            scopeKey: 'race-scope',
            modality: 'image',
            onProgress: async ev => {
              if (ev.phase === 'queued_locally') {
                if (ev.queuePosition !== undefined) observedPositions.push(ev.queuePosition);
                if (ev.queueDepth !== undefined) observedDepths.push(ev.queueDepth);
                await new Promise(r => setTimeout(r, 25));
              }
            },
          },
          async () => `ok-${idx}`,
        ),
      ),
    );

    // Give microtasks a tick while all accepted waiters are still awaiting async onProgress
    await new Promise(r => setTimeout(r, 5));
    assert.equal(scheduler.stats().queuedByScope['race-scope'], 3, 'maxQueueDepth=3 must never be bypassed');

    activeGate.resolve();
    const [activeRes, settled] = await Promise.all([activeTask, settledPromise]);
    assert.equal(activeRes, 'active');

    const fulfilled = settled.filter(r => r.status === 'fulfilled');
    const rejected = settled.filter(r => r.status === 'rejected');
    assert.equal(fulfilled.length, 3);
    assert.equal(rejected.length, 3);
    for (const rej of rejected) {
      assert.ok(isMediaSdkError(rej.reason) && rej.reason.code === 'queue_full');
    }
    assert.deepEqual(
      [...observedPositions].sort((a, b) => a - b),
      [1, 2, 3],
      'queued callers must observe strictly distinct queuePosition values (1, 2, 3)',
    );
    assert.deepEqual(
      [...observedDepths].sort((a, b) => a - b),
      [1, 2, 3],
    );
    assert.equal(scheduler.stats().activeTotal, 0);
    assert.equal(scheduler.stats().queuedTotal, 0);

    // Verify error thrown in async onProgress AFTER slot is granted mid-onProgress NEVER orphans a slot
    const hold2Started = deferred();
    const hold2Gate = deferred();
    const progressEntered = deferred();
    const progressFinish = deferred<void>();

    const holder2 = scheduler.run({ scopeKey: 'cleanup-scope', modality: 'image' }, async () => {
      hold2Started.resolve();
      await hold2Gate.promise;
    });
    await hold2Started.promise;

    const failingProgressTask = scheduler.run(
      {
        scopeKey: 'cleanup-scope',
        modality: 'image',
        onProgress: async ev => {
          if (ev.phase === 'queued_locally') {
            progressEntered.resolve();
            await progressFinish.promise;
          }
        },
      },
      async () => 'should-never-run',
    );
    await progressEntered.promise;

    // Release holder2 so pump() grants the slot while failingProgressTask is still inside onProgress
    hold2Gate.resolve();
    await holder2;
    await new Promise(r => setTimeout(r, 10));
    assert.equal(scheduler.stats().activeByScope['cleanup-scope'], 1);

    // Reject onProgress -> must release the granted slot immediately without orphaning it!
    progressFinish.reject(new Error('progress callback failed'));
    await assert.rejects(() => failingProgressTask, /progress callback failed/);
    assert.equal(scheduler.stats().activeTotal, 0);
    assert.equal(scheduler.stats().queuedTotal, 0);

    // Verify abort during onProgress AFTER slot was granted also releases the slot cleanly
    const hold3Started = deferred();
    const hold3Gate = deferred();
    const abortProgressEntered = deferred();
    const abortProgressFinish = deferred<void>();
    const ac = new AbortController();

    const holder3 = scheduler.run({ scopeKey: 'abort-scope', modality: 'image' }, async () => {
      hold3Started.resolve();
      await hold3Gate.promise;
    });
    await hold3Started.promise;

    const abortedProgressTask = scheduler.run(
      {
        scopeKey: 'abort-scope',
        modality: 'image',
        signal: ac.signal,
        onProgress: async ev => {
          if (ev.phase === 'queued_locally') {
            abortProgressEntered.resolve();
            await abortProgressFinish.promise;
          }
        },
      },
      async () => 'should-never-run',
    );
    await abortProgressEntered.promise;

    hold3Gate.resolve();
    await holder3;
    await new Promise(r => setTimeout(r, 10));
    assert.equal(scheduler.stats().activeByScope['abort-scope'], 1);

    ac.abort();
    abortProgressFinish.resolve();
    await assert.rejects(() => abortedProgressTask, err => isMediaSdkError(err) && err.code === 'aborted');
    assert.equal(scheduler.stats().activeTotal, 0);
    assert.equal(scheduler.stats().queuedTotal, 0);
  });

  it('P0-1: requeue releases local slot & external lease before cooldown sleep, passes ScheduleRunContext + onRequeue, and NEVER requeues after taskId', async () => {
    let activeRemoteLeases = 0;
    let leaseSeq = 0;
    const leaseLog: string[] = [];

    const adapter: ConcurrencyLeaseAdapter = {
      async tryAcquire(req) {
        const id = `lease-${++leaseSeq}`;
        activeRemoteLeases++;
        leaseLog.push(`acquire:${req.scopeKey}:${req.modality}:${id}`);
        return {
          leaseId: id,
          async release() {
            await new Promise(r => setTimeout(r, 5));
            activeRemoteLeases--;
            leaseLog.push(`release:${req.scopeKey}:${req.modality}:${id}`);
          },
        };
      },
    };

    const scheduler = createConcurrencyScheduler({
      maxConcurrent: 1,
      baseBusyCooldownMs: 80,
      maxBusyCooldownMs: 250,
      maxBusyRequeues: 2,
      leaseAdapter: adapter,
    });

    const contexts: ScheduleRunContext[] = [];
    const requeues: ScheduleRequeueInfo[] = [];
    let observedActiveDuringRequeue = -1;
    let observedRemoteLeasesDuringRequeue = -1;
    let siblingCompletedDuringCooldown = false;

    const result = await scheduler.run(
      {
        scopeKey: 'tenant-requeue',
        modality: 'video',
        hasSubmittedTask: () => false,
        onRequeue: async info => {
          requeues.push(info);
          observedActiveDuringRequeue = scheduler.stats().activeTotal;
          observedRemoteLeasesDuringRequeue = activeRemoteLeases;
          // Another modality in the SAME scope (maxConcurrent: 1) MUST be able to acquire the freed slot immediately!
          const sibling = await scheduler.run(
            { scopeKey: 'tenant-requeue', modality: 'image' },
            async () => 'sibling-ran-during-cooldown',
          );
          siblingCompletedDuringCooldown = sibling === 'sibling-ran-during-cooldown';
        },
      },
      async ctx => {
        contexts.push(ctx);
        if (ctx.attempt === 1) {
          throw new MediaSdkError('Server busy before task submission', {
            code: 'video_concurrency_limit_exceeded',
            source: 'api',
            status: 429,
            retryable: true,
            retryAfterMs: 80,
          });
        }
        return `succeeded-attempt-${ctx.attempt}`;
      },
    );

    assert.equal(result, 'succeeded-attempt-2');
    assert.equal(observedActiveDuringRequeue, 0, 'local slot MUST be released before onRequeue & cooldown sleep');
    assert.equal(observedRemoteLeasesDuringRequeue, 0, 'distributed lease MUST be released before onRequeue & cooldown sleep');
    assert.equal(siblingCompletedDuringCooldown, true, 'freed slot must be immediately usable during cooldown');
    assert.equal(activeRemoteLeases, 0);
    assert.equal(scheduler.stats().activeTotal, 0);

    // Verify onRequeue payload
    assert.equal(requeues.length, 1);
    assert.equal(requeues[0].requeueCount, 1);
    assert.equal(requeues[0].nextAttempt, 2);
    assert.equal(requeues[0].cooldownMs, 80);
    assert.ok(isMediaSdkError(requeues[0].error) && requeues[0].error.status === 429);

    // Verify ScheduleRunContext across attempts
    assert.equal(contexts.length, 2);
    assert.equal(contexts[0].attempt, 1);
    assert.equal(contexts[0].requeueCount, 0);
    assert.ok(contexts[0].slotAcquiredAt > 0);
    assert.ok(contexts[0].attemptQueueWaitMs >= 0);
    assert.equal(contexts[0].totalQueueWaitMs, contexts[0].attemptQueueWaitMs);

    assert.equal(contexts[1].attempt, 2);
    assert.equal(contexts[1].requeueCount, 1);
    assert.ok(contexts[1].slotAcquiredAt >= contexts[0].slotAcquiredAt);
    assert.ok(contexts[1].attemptQueueWaitMs >= 50, `expected cooldown wait >=50ms, got ${contexts[1].attemptQueueWaitMs}ms`);
    assert.equal(
      contexts[1].totalQueueWaitMs,
      contexts[0].attemptQueueWaitMs + contexts[1].attemptQueueWaitMs,
    );

    // Verify strict release-before-next-acquire order in lease log
    const firstVideoReleaseIdx = leaseLog.findIndex(e => e.startsWith('release:tenant-requeue:video:'));
    let secondVideoAcquireIdx = -1;
    for (let idx = leaseLog.length - 1; idx >= 0; idx--) {
      if (leaseLog[idx].startsWith('acquire:tenant-requeue:video:')) {
        secondVideoAcquireIdx = idx;
        break;
      }
    }
    assert.ok(firstVideoReleaseIdx !== -1 && secondVideoAcquireIdx > firstVideoReleaseIdx);

    // Anti-double-billing invariant 1: NEVER requeue if caught MediaSdkError carries taskId (even when hasSubmittedTask returns false!)
    let errTaskIdAttempts = 0;
    let errTaskIdRequeues = 0;
    await assert.rejects(
      () =>
        scheduler.run(
          {
            scopeKey: 'tenant-anti-double-bill',
            modality: 'video',
            hasSubmittedTask: () => false,
            onRequeue: () => {
              errTaskIdRequeues++;
            },
          },
          async () => {
            errTaskIdAttempts++;
            throw new MediaSdkError('429 during polling after taskId existed', {
              code: 'server_busy',
              source: 'api',
              status: 429,
              retryable: true,
              taskId: 'mit_existing_paid_task',
            });
          },
        ),
      err => isMediaSdkError(err) && err.taskId === 'mit_existing_paid_task',
    );
    assert.equal(errTaskIdAttempts, 1);
    assert.equal(errTaskIdRequeues, 0);

    // Anti-double-billing invariant 2: NEVER requeue if hasSubmittedTask() flips true before throwing 429 without taskId
    let submittedFlag = false;
    let submittedAttempts = 0;
    let submittedRequeues = 0;
    await assert.rejects(
      () =>
        scheduler.run(
          {
            scopeKey: 'tenant-anti-double-bill-2',
            modality: 'video',
            hasSubmittedTask: () => submittedFlag,
            onRequeue: () => {
              submittedRequeues++;
            },
          },
          async () => {
            submittedAttempts++;
            submittedFlag = true;
            throw new MediaSdkError('Transient 429 right after submit', {
              code: 'upstream_rate_limited',
              source: 'api',
              status: 429,
              retryable: true,
            });
          },
        ),
      err => isMediaSdkError(err) && err.code === 'upstream_rate_limited',
    );
    assert.equal(submittedAttempts, 1);
    assert.equal(submittedRequeues, 0);
    assert.equal(activeRemoteLeases, 0);
    assert.equal(scheduler.stats().activeTotal, 0);
  });

  it('distributed 429 cooldown sharing: two independent schedulers (Pod A & Pod B) share ThrottleStateAdapter with lane isolation and Math.max adoption', async () => {
    const sharedStore = new Map<string, SharedThrottleSnapshot>();
    const successCalls: string[] = [];
    let recordThrottleCompleted = false;

    const throttleAdapter: ThrottleStateAdapter = {
      async getCooldown(laneKey) {
        const snap = sharedStore.get(laneKey);
        return snap ? { ...snap } : null;
      },
      async recordThrottle(laneKey, update) {
        // Simulate async Redis round-trip to verify scheduler.run() awaits propagation before returning/releasing
        await new Promise(r => setTimeout(r, 15));
        const prev = sharedStore.get(laneKey);
        const merged: SharedThrottleSnapshot = {
          cooldownUntil: Math.max(prev?.cooldownUntil ?? 0, update.cooldownUntil),
          consecutive429s: Math.max(prev?.consecutive429s ?? 0, update.consecutive429s),
        };
        sharedStore.set(laneKey, merged);
        recordThrottleCompleted = true;
        return merged;
      },
      async recordSuccess(laneKey) {
        successCalls.push(laneKey);
        sharedStore.delete(laneKey);
      },
    };

    const podA = createConcurrencyScheduler({
      maxConcurrent: 4,
      baseBusyCooldownMs: 120,
      maxBusyCooldownMs: 500,
      maxBusyRequeues: 0,
      throttleAdapter,
    });
    const podB = createConcurrencyScheduler({
      maxConcurrent: 4,
      baseBusyCooldownMs: 120,
      maxBusyCooldownMs: 500,
      maxBusyRequeues: 0,
      throttleAdapter,
    });

    // Pod A hits a 429 on scope=tenantA, modality=image
    await assert.rejects(
      () =>
        podA.run({ scopeKey: 'tenantA', modality: 'image' }, async () => {
          throw new MediaSdkError('Upstream rate limited tenantA', {
            code: 'upstream_rate_limited',
            source: 'api',
            status: 429,
            retryable: true,
            retryAfterMs: 120,
          });
        }),
      err => isMediaSdkError(err) && err.status === 429,
    );

    assert.equal(recordThrottleCompleted, true, 'Pod A must await async recordThrottle before settling/releasing');
    const sharedSnap = sharedStore.get('tenantA::image');
    assert.ok(sharedSnap && sharedSnap.cooldownUntil > Date.now(), 'shared store must hold active cooldown for tenantA::image');

    // Immediately dispatch tenantA/image and tenantB/image on independent Pod B
    let tenantAStartedAt = 0;
    let tenantBCompletedAt = 0;

    const podBTaskA = podB.run({ scopeKey: 'tenantA', modality: 'image' }, async () => {
      tenantAStartedAt = Date.now();
      return 'podB-tenantA-ok';
    });
    const podBTaskB = podB.run({ scopeKey: 'tenantB', modality: 'image' }, async () => {
      tenantBCompletedAt = Date.now();
      return 'podB-tenantB-ok';
    });

    // tenantB/image on Pod B must NOT be blocked by tenantA's shared cooldown
    const resB = await Promise.race([
      podBTaskB,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('tenantB/image was unexpectedly blocked by tenantA cooldown')), 80),
      ),
    ]);
    assert.equal(resB, 'podB-tenantB-ok');
    assert.ok(
      tenantBCompletedAt < sharedSnap.cooldownUntil,
      'tenantB/image must finish well before tenantA cooldown expires',
    );

    // While tenantA is waiting on Pod B, Pod B must have synced the remote cooldown into its local LRU map
    const syncedOnPodB = podB.stats().throttledLanes.find(l => l.lane === 'tenantA::image');
    assert.ok(syncedOnPodB, 'Pod B must sync shared cooldown into its local throttles Map');
    assert.equal(syncedOnPodB.cooldownUntil, sharedSnap.cooldownUntil);

    // tenantA/image on Pod B runs cleanly once the shared cooldown expires
    const resA = await podBTaskA;
    assert.equal(resA, 'podB-tenantA-ok');
    assert.ok(
      tenantAStartedAt >= sharedSnap.cooldownUntil - 5,
      `Pod B dispatched tenantA too early: startedAt=${tenantAStartedAt}, cooldownUntil=${sharedSnap.cooldownUntil}`,
    );
    assert.ok(tenantAStartedAt > tenantBCompletedAt);
    assert.ok(successCalls.includes('tenantA::image'), 'Pod B must notify throttleAdapter.recordSuccess on completion');
    assert.equal(podA.stats().activeTotal, 0);
    assert.equal(podB.stats().activeTotal, 0);
    assert.equal(podB.stats().queuedTotal, 0);

    // Verify Math.max adoption: while Pod A's request is in flight, another pod records a higher cooldownUntil;
    // when Pod A's request hits 429 and calls recordThrottle, Pod A adopts the higher remote cooldownUntil locally.
    let higherCooldownUntil = 0;

    await assert.rejects(
      () =>
        podA.run({ scopeKey: 'tenantC', modality: 'video' }, async () => {
          higherCooldownUntil = Date.now() + 260;
          sharedStore.set('tenantC::video', { cooldownUntil: higherCooldownUntil, consecutive429s: 4 });
          throw new MediaSdkError('Another 429 on tenantC', {
            code: 'rate_limit_exceeded',
            source: 'api',
            status: 429,
            retryable: true,
            retryAfterMs: 120,
          });
        }),
      err => isMediaSdkError(err) && err.status === 429,
    );

    const adoptedLane = podA.stats().throttledLanes.find(l => l.lane === 'tenantC::video');
    assert.ok(adoptedLane, 'Pod A must retain tenantC::video throttle state');
    assert.ok(
      adoptedLane.cooldownUntil >= higherCooldownUntil,
      `expected Pod A to adopt higher remote cooldownUntil >= ${higherCooldownUntil}, got ${adoptedLane.cooldownUntil}`,
    );
    assert.equal(adoptedLane.consecutiveHits, 4);
  });

  it('distributed 429 cooldown sharing: optional throttle methods embedded directly on ConcurrencyLeaseAdapter work without separate throttleAdapter', async () => {
    const sharedCooldowns = new Map<string, SharedThrottleSnapshot>();
    const events: string[] = [];
    let activeRemoteLeases = 0;
    let leaseSeq = 0;
    const tryAcquireCallsByLane = new Map<string, number>();

    const combinedAdapter: ConcurrencyLeaseAdapter = {
      async tryAcquire(req) {
        const lane = `${req.scopeKey}::${req.modality}`;
        tryAcquireCallsByLane.set(lane, (tryAcquireCallsByLane.get(lane) ?? 0) + 1);
        activeRemoteLeases++;
        const id = `combined-lease-${++leaseSeq}`;
        events.push(`lease:acquire:${lane}:${id}`);
        return {
          leaseId: id,
          async release() {
            activeRemoteLeases--;
            events.push(`lease:release:${lane}:${id}`);
          },
        };
      },
      async getCooldown(laneKey) {
        const snap = sharedCooldowns.get(laneKey);
        return snap ? { ...snap } : null;
      },
      async recordThrottle(laneKey, update) {
        await new Promise(r => setTimeout(r, 15));
        const prev = sharedCooldowns.get(laneKey);
        const merged: SharedThrottleSnapshot = {
          cooldownUntil: Math.max(prev?.cooldownUntil ?? 0, update.cooldownUntil),
          consecutive429s: Math.max(prev?.consecutive429s ?? 0, update.consecutive429s),
        };
        sharedCooldowns.set(laneKey, merged);
        events.push(`throttle:record:${laneKey}`);
        return merged;
      },
      async recordSuccess(laneKey) {
        events.push(`throttle:success:${laneKey}`);
        sharedCooldowns.delete(laneKey);
      },
    };

    // Note: ONLY `leaseAdapter` is configured — no separate `throttleAdapter`!
    const podA = createConcurrencyScheduler({
      maxConcurrent: 4,
      baseBusyCooldownMs: 110,
      maxBusyCooldownMs: 400,
      maxBusyRequeues: 0,
      leaseAdapter: combinedAdapter,
    });
    const podB = createConcurrencyScheduler({
      maxConcurrent: 4,
      baseBusyCooldownMs: 110,
      maxBusyCooldownMs: 400,
      maxBusyRequeues: 0,
      leaseAdapter: combinedAdapter,
    });

    await assert.rejects(
      () =>
        podA.run({ scopeKey: 'tenant-combined', modality: 'video' }, async () => {
          throw new MediaSdkError('429 on combined adapter', {
            code: 'video_concurrency_limit_exceeded',
            source: 'api',
            status: 429,
            retryable: true,
            retryAfterMs: 110,
          });
        }),
      err => isMediaSdkError(err) && err.status === 429,
    );

    // recordThrottle MUST finish before the distributed lease is released
    const throttleIdx = events.indexOf('throttle:record:tenant-combined::video');
    const releaseIdx = events.findIndex(e => e.startsWith('lease:release:tenant-combined::video:'));
    assert.ok(
      throttleIdx !== -1 && releaseIdx !== -1 && throttleIdx < releaseIdx,
      `expected throttle:record before lease:release, got events=${JSON.stringify(events)}`,
    );

    const sharedSnap = sharedCooldowns.get('tenant-combined::video');
    assert.ok(sharedSnap);
    const tryAcquireCountBeforePodB = tryAcquireCallsByLane.get('tenant-combined::video') ?? 0;

    let podBStartedAt = 0;
    const podBThrottled = podB.run({ scopeKey: 'tenant-combined', modality: 'video' }, async () => {
      podBStartedAt = Date.now();
      return 'podB-combined-ok';
    });

    // Give pump a tick to hit getCooldown — it must NOT call tryAcquire while in cooldown!
    await new Promise(r => setTimeout(r, 20));
    assert.equal(
      tryAcquireCallsByLane.get('tenant-combined::video'),
      tryAcquireCountBeforePodB,
      'pump must skip tryAcquire while remote cooldown is active',
    );

    // Unrelated tenant on Pod B runs immediately without waiting on tenant-combined's cooldown
    const otherRes = await Promise.race([
      podB.run({ scopeKey: 'tenant-other', modality: 'video' }, async () => 'other-immediate'),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('tenant-other was blocked by tenant-combined cooldown')), 70),
      ),
    ]);
    assert.equal(otherRes, 'other-immediate');

    assert.equal(await podBThrottled, 'podB-combined-ok');
    assert.ok(
      podBStartedAt >= sharedSnap.cooldownUntil - 5,
      `Pod B dispatched too early: startedAt=${podBStartedAt}, cooldownUntil=${sharedSnap.cooldownUntil}`,
    );
    assert.equal(
      tryAcquireCallsByLane.get('tenant-combined::video'),
      tryAcquireCountBeforePodB + 1,
      'tryAcquire should run once cooldown expires',
    );
    assert.ok(events.includes('throttle:success:tenant-combined::video'));
    assert.equal(activeRemoteLeases, 0);
    assert.equal(podA.stats().activeTotal, 0);
    assert.equal(podB.stats().activeTotal, 0);
  });

  it('distributed 429 cooldown sharing: transient errors in getCooldown / recordThrottle / recordSuccess are cleanly isolated and fall back to local throttling', async () => {
    // Part 1: Async rejections from all three adapter hooks
    let asyncGetCalls = 0;
    let asyncRecordThrottleCalls = 0;
    let asyncRecordSuccessCalls = 0;

    const failingAsyncAdapter: ThrottleStateAdapter = {
      async getCooldown() {
        asyncGetCalls++;
        throw new Error('redis ECONNREFUSED on getCooldown');
      },
      async recordThrottle() {
        asyncRecordThrottleCalls++;
        throw new Error('redis ECONNREFUSED on recordThrottle');
      },
      async recordSuccess() {
        asyncRecordSuccessCalls++;
        throw new Error('redis ECONNREFUSED on recordSuccess');
      },
    };

    const asyncScheduler = createConcurrencyScheduler({
      maxConcurrent: 2,
      baseBusyCooldownMs: 70,
      maxBusyCooldownMs: 200,
      maxBusyRequeues: 1,
      throttleAdapter: failingAsyncAdapter,
    });

    const asyncAttemptTimes: number[] = [];
    const asyncRes = await asyncScheduler.run(
      { scopeKey: 'resilient-async', modality: 'image', hasSubmittedTask: () => false },
      async ctx => {
        asyncAttemptTimes.push(Date.now());
        if (ctx.attempt === 1) {
          throw new MediaSdkError('429 during Redis outage', {
            code: 'upstream_rate_limited',
            source: 'api',
            status: 429,
            retryable: true,
            retryAfterMs: 70,
          });
        }
        return 'recovered-despite-async-redis-failure';
      },
    );

    assert.equal(asyncRes, 'recovered-despite-async-redis-failure');
    assert.equal(asyncAttemptTimes.length, 2);
    assert.ok(
      asyncAttemptTimes[1] - asyncAttemptTimes[0] >= 55,
      `local cooldown must still apply when Redis fails; delta=${asyncAttemptTimes[1] - asyncAttemptTimes[0]}ms`,
    );
    assert.ok(asyncGetCalls >= 2);
    assert.equal(asyncRecordThrottleCalls, 1);
    assert.equal(asyncRecordSuccessCalls, 1);
    assert.equal(asyncScheduler.stats().activeTotal, 0);
    assert.equal(asyncScheduler.stats().queuedTotal, 0);

    // Part 2: Synchronous throws from all three adapter hooks
    let syncGetCalls = 0;
    let syncRecordThrottleCalls = 0;
    let syncRecordSuccessCalls = 0;

    const failingSyncAdapter: ThrottleStateAdapter = {
      getCooldown() {
        syncGetCalls++;
        throw new Error('sync crash on getCooldown');
      },
      recordThrottle() {
        syncRecordThrottleCalls++;
        throw new Error('sync crash on recordThrottle');
      },
      recordSuccess() {
        syncRecordSuccessCalls++;
        throw new Error('sync crash on recordSuccess');
      },
    };

    const syncScheduler = createConcurrencyScheduler({
      maxConcurrent: 2,
      baseBusyCooldownMs: 70,
      maxBusyCooldownMs: 200,
      maxBusyRequeues: 1,
      throttleAdapter: failingSyncAdapter,
    });

    const syncAttemptTimes: number[] = [];
    const syncRes = await syncScheduler.run(
      { scopeKey: 'resilient-sync', modality: 'image', hasSubmittedTask: () => false },
      async ctx => {
        syncAttemptTimes.push(Date.now());
        if (ctx.attempt === 1) {
          throw new MediaSdkError('429 during sync adapter crash', {
            code: 'server_busy',
            source: 'api',
            status: 429,
            retryable: true,
            retryAfterMs: 70,
          });
        }
        return 'recovered-despite-sync-redis-failure';
      },
    );

    assert.equal(syncRes, 'recovered-despite-sync-redis-failure');
    assert.equal(syncAttemptTimes.length, 2);
    assert.ok(
      syncAttemptTimes[1] - syncAttemptTimes[0] >= 55,
      `local cooldown must still apply on sync adapter throw; delta=${syncAttemptTimes[1] - syncAttemptTimes[0]}ms`,
    );
    assert.ok(syncGetCalls >= 2);
    assert.equal(syncRecordThrottleCalls, 1);
    assert.equal(syncRecordSuccessCalls, 1);

    // Direct recordBusy / recordSuccess calls must also isolate sync errors cleanly
    const directCooldown = syncScheduler.recordBusy('direct-scope', 'video', 80);
    assert.equal(directCooldown, 80);
    assert.doesNotThrow(() => syncScheduler.recordSuccess('direct-scope', 'video'));
    assert.equal(syncScheduler.stats().activeTotal, 0);
    assert.equal(syncScheduler.stats().queuedTotal, 0);
  });

  it('distributed 429 cooldown sharing: async throttleAdapter.getCooldown preserves pumpDirty wakeup guarantee and post-await invariants', async () => {
    // Part 1: Lost-wakeup deadlock regression — release() fires while pump() is awaiting another scope's getCooldown
    const scopeBEnteredGetCooldown = deferred();
    const scopeBReleaseGetCooldown = deferred();
    const scopeA1Started = deferred();
    const scopeA1Finish = deferred();

    const scheduler = createConcurrencyScheduler({
      maxConcurrent: 1,
      throttleAdapter: {
        async getCooldown(laneKey) {
          if (laneKey === 'scope-b::image') {
            scopeBEnteredGetCooldown.resolve();
            await scopeBReleaseGetCooldown.promise;
          }
          return null;
        },
        recordThrottle() {},
      },
    });

    const taskA1 = scheduler.run({ scopeKey: 'scope-a', modality: 'image' }, async () => {
      scopeA1Started.resolve();
      await scopeA1Finish.promise;
      return 'a1';
    });
    await scopeA1Started.promise;

    // Queue taskA2 ahead of taskB so pump() skips taskA2 (scope-a full) then awaits taskB's getCooldown
    const taskA2 = scheduler.run({ scopeKey: 'scope-a', modality: 'image', priority: 10 }, async () => 'a2');
    await new Promise(r => setTimeout(r, 5));
    const taskB = scheduler.run({ scopeKey: 'scope-b', modality: 'image', priority: 0 }, async () => 'b1');

    // Wait until pump() is strictly suspended inside scope-b's getCooldown
    await scopeBEnteredGetCooldown.promise;

    // Release scope-a's slot MID-getCooldown -> release() calls pump() while pumping === true (sets pumpDirty = true)
    scopeA1Finish.resolve();
    assert.equal(await taskA1, 'a1');

    // Resume scope-b's getCooldown; pumpDirty must trigger an immediate second pass for taskA2
    scopeBReleaseGetCooldown.resolve();

    const completed = await Promise.race([
      Promise.all([taskA2, taskB]),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Deadlock: taskA2 lost its wakeup during async getCooldown')), 500),
      ),
    ]);
    assert.deepEqual(completed, ['a2', 'b1']);
    assert.equal(scheduler.stats().activeTotal, 0);
    assert.equal(scheduler.stats().queuedTotal, 0);

    // Part 2: Same-scope release mid-getCooldown must NOT overwrite live active count with stale +1
    const c1Started = deferred();
    const c1Finish = deferred();
    const c2EnteredGetCooldown = deferred();
    const c2ReleaseGetCooldown = deferred();
    const c2Started = deferred();
    const c2Finish = deferred();
    let cGetCount = 0;

    const sameScopeScheduler = createConcurrencyScheduler({
      maxConcurrent: 2,
      throttleAdapter: {
        async getCooldown() {
          cGetCount++;
          if (cGetCount === 2) {
            c2EnteredGetCooldown.resolve();
            await c2ReleaseGetCooldown.promise;
          }
          return null;
        },
        recordThrottle() {},
      },
    });

    const c1 = sameScopeScheduler.run({ scopeKey: 'scope-c', modality: 'image' }, async () => {
      c1Started.resolve();
      await c1Finish.promise;
      return 'c1';
    });
    await c1Started.promise;

    const c2 = sameScopeScheduler.run({ scopeKey: 'scope-c', modality: 'image' }, async () => {
      c2Started.resolve();
      await c2Finish.promise;
      return 'c2';
    });
    await c2EnteredGetCooldown.promise;

    // Finish c1 while c2 is mid-getCooldown (scopeActive drops 1 -> 0)
    c1Finish.resolve();
    assert.equal(await c1, 'c1');
    assert.equal(sameScopeScheduler.stats().activeByScope['scope-c'], undefined);

    c2ReleaseGetCooldown.resolve();
    await c2Started.promise;
    // Must be 1 (live 0 + 1), NOT corrupted 2 (stale 1 + 1)!
    assert.equal(sameScopeScheduler.stats().activeByScope['scope-c'], 1);

    c2Finish.resolve();
    assert.equal(await c2, 'c2');
    assert.equal(sameScopeScheduler.stats().activeTotal, 0);

    // Part 3: Abort mid-getCooldown cleanly rejects waiter without leaking slots or executing task body
    const dEnteredGetCooldown = deferred();
    const dReleaseGetCooldown = deferred();
    let dExecuted = false;
    const ac = new AbortController();

    const abortScheduler = createConcurrencyScheduler({
      maxConcurrent: 1,
      throttleAdapter: {
        async getCooldown() {
          dEnteredGetCooldown.resolve();
          await dReleaseGetCooldown.promise;
          return null;
        },
        recordThrottle() {},
      },
    });

    const dTask = abortScheduler.run({ scopeKey: 'scope-d', modality: 'image', signal: ac.signal }, async () => {
      dExecuted = true;
      return 'should-not-run';
    });
    await dEnteredGetCooldown.promise;

    ac.abort();
    dReleaseGetCooldown.resolve();

    await assert.rejects(() => dTask, err => isMediaSdkError(err) && err.code === 'aborted');
    assert.equal(dExecuted, false);
    assert.equal(abortScheduler.stats().activeTotal, 0);
    assert.equal(abortScheduler.stats().queuedTotal, 0);
  });

  it('multi-tenant burst stress with shared ThrottleStateAdapter + ConcurrencyLeaseAdapter isolates clean tenants and bounds tracked throttle lanes', async () => {
    const sharedCooldowns = new Map<string, { cooldownUntil: number; consecutive429s: number }>();
    const activeLeases = new Map<string, number>();
    let leaseSeq = 0;

    const makeLeaseAdapter = (): ConcurrencyLeaseAdapter => ({
      tryAcquire(ctx) {
        const current = activeLeases.get(ctx.scopeKey) ?? 0;
        if (current >= ctx.limit) return null;
        activeLeases.set(ctx.scopeKey, current + 1);
        let released = false;
        return {
          leaseId: `lease_${++leaseSeq}`,
          release() {
            if (released) return;
            released = true;
            activeLeases.set(ctx.scopeKey, Math.max(0, (activeLeases.get(ctx.scopeKey) ?? 1) - 1));
          },
        };
      },
    });

    const sharedThrottle: ThrottleStateAdapter = {
      getCooldown(laneKey) {
        const entry = sharedCooldowns.get(laneKey);
        if (!entry || entry.cooldownUntil <= Date.now()) return null;
        return { ...entry };
      },
      recordThrottle(laneKey, update) {
        const prev = sharedCooldowns.get(laneKey);
        const merged = {
          cooldownUntil: Math.max(prev?.cooldownUntil ?? 0, update.cooldownUntil),
          consecutive429s: Math.max(prev?.consecutive429s ?? 0, update.consecutive429s),
        };
        sharedCooldowns.set(laneKey, merged);
        return merged;
      },
      recordSuccess(laneKey) {
        sharedCooldowns.delete(laneKey);
      },
    };

    const pod1 = createConcurrencyScheduler({
      maxConcurrent: 2,
      maxTrackedThrottleLanes: 8,
      baseBusyCooldownMs: 80,
      maxBusyCooldownMs: 200,
      maxBusyRequeues: 1,
      leaseAdapter: makeLeaseAdapter(),
      throttleAdapter: sharedThrottle,
    });
    const pod2 = createConcurrencyScheduler({
      maxConcurrent: 2,
      maxTrackedThrottleLanes: 8,
      baseBusyCooldownMs: 80,
      maxBusyCooldownMs: 200,
      maxBusyRequeues: 1,
      leaseAdapter: makeLeaseAdapter(),
      throttleAdapter: sharedThrottle,
    });

    // Tenant A hits 429 on Pod 1 -> propagates shared cooldown
    const t0 = Date.now();
    let tenantASecondPodStart = 0;
    let tenantBSecondPodDone = 0;

    const taskA1 = pod1.run({ scopeKey: 'tenant-A', modality: 'image', hasSubmittedTask: () => false }, async ctx => {
      if (ctx.attempt === 1) {
        throw new MediaSdkError('429 burst', { code: 'rate_limited', source: 'api', status: 429, retryable: true, retryAfterMs: 85 });
      }
      return 'A1-ok';
    });

    await new Promise(r => setTimeout(r, 15));

    const taskA2 = pod2.run({ scopeKey: 'tenant-A', modality: 'image' }, async () => {
      tenantASecondPodStart = Date.now() - t0;
      return 'A2-ok';
    });
    const taskB = pod2.run({ scopeKey: 'tenant-B', modality: 'image' }, async () => {
      tenantBSecondPodDone = Date.now() - t0;
      return 'B-fast';
    });

    const [resA1, resA2, resB] = await Promise.all([taskA1, taskA2, taskB]);
    assert.equal(resA1, 'A1-ok');
    assert.equal(resA2, 'A2-ok');
    assert.equal(resB, 'B-fast');
    assert.ok(tenantBSecondPodDone < 55, `clean tenant-B must not be delayed by tenant-A 429; took ${tenantBSecondPodDone}ms`);
    assert.ok(tenantASecondPodStart >= 70, `Pod 2 tenant-A must observe Pod 1 shared cooldown; started at ${tenantASecondPodStart}ms`);

    // Flood 20 distinct throttle lanes and verify bounded LRU <= maxTrackedThrottleLanes (8)
    for (let i = 0; i < 20; i++) {
      pod1.recordBusy(`flood-tenant-${i}`, 'video', 500);
    }
    assert.ok(pod1.stats().throttledLanes.length <= 8, `throttles must stay <= 8, got ${pod1.stats().throttledLanes.length}`);
    assert.equal(pod1.stats().activeTotal, 0);
    assert.equal(pod2.stats().activeTotal, 0);
    assert.equal(activeLeases.get('tenant-A') ?? 0, 0);
    assert.equal(activeLeases.get('tenant-B') ?? 0, 0);
  });
});
