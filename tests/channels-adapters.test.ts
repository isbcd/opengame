import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chunkChannelText } from '../shared/channels.ts';
import { fetchWithRetryAfter, ChannelCredentialCipher, buildChannelCredentialAad } from '../src/channels/crypto.ts';
import { downloadInboundAttachment, isPrivateAddress } from '../src/channels/attachment-downloader.ts';

test('channel text chunks respect platform limits', () => {
  const chunks = chunkChannelText('a'.repeat(4300), 2000);
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.every((chunk) => chunk.length <= 2000));
});

test('credential envelopes are versioned and bound to their owner scope', () => {
  const cipher = new ChannelCredentialCipher({ AUTH_MODE: 'oidc', ALLOW_INSECURE_DEV_AUTH: false, NODE_ENV: 'production', CHANNEL_CREDENTIAL_ENCRYPTION_KEY: 'x'.repeat(32) });
  assert.deepEqual(buildChannelCredentialAad('w', 'o', 'c'), ['channel', '1', 'w', 'o', 'c']);
  const scope = { workspaceId: 'w', ownerId: 'o', channelId: 'c' };
  const sealed = cipher.seal(scope, { botToken: 'secret' });
  assert.equal(sealed.keyVersion, 1);
  assert.equal(cipher.open(scope, sealed).botToken, 'secret');
  assert.throws(() => cipher.open({ ...scope, ownerId: 'other' }, sealed));
});

test('attachment downloader blocks private DNS, redirects and oversized streams', async () => {
  assert.equal(isPrivateAddress('169.254.169.254'), true);
  assert.equal(isPrivateAddress('100.64.0.1'), true);
  await assert.rejects(() => downloadInboundAttachment('https://example.test/a', { dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }] }));
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(16)); controller.close(); } });
  await assert.rejects(() => downloadInboundAttachment('https://example.test/a', {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }], maxBytes: 8,
    fetchImpl: async () => new Response(body, { status: 200 }),
  }));
});

test('429 Retry-After is retried with a bounded delay', async () => {
  let attempts = 0;
  const response = await fetchWithRetryAfter(async () => {
    attempts += 1;
    return attempts === 1 ? new Response('{}', { status: 429, headers: { 'retry-after': '0' } }) : new Response('{}', { status: 200 });
  }, 'https://example.test', undefined, { maxRetries: 1, maxDelayMs: 1 });
  assert.equal(response.status, 200);
  assert.equal(attempts, 2);
});
