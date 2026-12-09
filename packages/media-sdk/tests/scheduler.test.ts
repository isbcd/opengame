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
});
