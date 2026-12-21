import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateChannelsWorkerEncryptionKey, startChannelsWorker } from '../../src/entrypoints/worker-channels.ts';
import { createInMemoryCloudTurnJobPort } from '../../src/channels/turn-job-port.ts';
import { nodeHttpFetch } from '../harness/channel-simulator.ts';

test('worker encryption startup is fail-closed', () => {
  assert.throws(() => validateChannelsWorkerEncryptionKey({}), /ENCRYPTION_KEY/);
  validateChannelsWorkerEncryptionKey({ CHANNEL_CREDENTIAL_ENCRYPTION_KEY: 'v2:' + 'x'.repeat(32) });
});

test('worker exposes health and readiness probes', async () => {
  const worker = startChannelsWorker({ port: 0, host: '127.0.0.1' });
  const { port } = await worker.ready;
  assert.equal((await nodeHttpFetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  assert.equal((await nodeHttpFetch(`http://127.0.0.1:${port}/readyz`)).status, 200);
  await worker.shutdown();
});

test('durable turn port deduplicates submissions and callback enqueue', async () => {
  const port = createInMemoryCloudTurnJobPort();
  const first = await port.submit({ idempotencyKey: 'same', workspaceId: 'w', channelId: 'c', payload: { text: 'hi' } });
  const second = await port.submit({ idempotencyKey: 'same', workspaceId: 'w', channelId: 'c', payload: { text: 'duplicate' } });
  assert.equal(first.id, second.id);
  const callback = await port.enqueueCallback!({ deliveryId: 'd', jobId: first.id, channelId: 'c', payload: { ok: true } });
  assert.equal((await port.enqueueCallback!({ deliveryId: 'd', jobId: first.id, channelId: 'c', payload: {} })).deliveryId, callback.deliveryId);
  assert.equal((await port.claimPendingCallbacks!(1)).length, 1);
});
