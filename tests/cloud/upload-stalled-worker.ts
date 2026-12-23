import { randomUUID } from 'node:crypto';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { createDbHandle } from '../../src/db/client.ts';
import { createLogger } from '../../src/infra/logger.ts';
import { claimUpload, mediaIngestAttempt } from '../../src/workers/upload-claim.ts';
import { MemoryStorage } from './asset-cas-storage-fixture.ts';

// Stop at the durable claim boundary. The parent kills this process without closing the queue.
process.once('message', ({ connectionString, redisUrl, queueName, enforce }) => {
  const { db } = createDbHandle({ connectionString });
  const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
  new Worker(queueName, async job => {
    const claim = await claimUpload({
      db, workerId: 'first', libraryQuotaHardBlockEnabled: enforce, ...mediaIngestAttempt(job),
      storage: new MemoryStorage(), logger: createLogger(), eventBus: { publish: async () => 1 },
    }, job.data, randomUUID());
    if (!('ticket' in claim)) throw new Error('Expected an initial delivery');
    process.send?.(job.stalledCounter);
    return new Promise(() => {});
  }, { connection, skipStalledCheck: true, lockDuration: 400 });
});
