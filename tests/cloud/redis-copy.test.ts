import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { Redis } from 'ioredis';
import { runtimeEnv } from '../../shared/runtime-env.ts';

function run(mode: string, from: string, to: string, failure?: string) {
  const result = spawnSync(process.execPath, ['scripts/redis-copy.mjs', mode], {
    encoding: 'utf8',
    env: { NODE_EXTRA_CA_CERTS: runtimeEnv.source.NODE_EXTRA_CA_CERTS,
      DEBUG: 'ioredis:*', REDIS_SOURCE_URL: from, REDIS_TARGET_URL: to },
  });
  assert.equal(result.status, failure ? 1 : 0);
  assert.equal(result.stderr.trim(), failure ?? '');
  return result.stdout.trim();
}

it('rejects invalid settings and arguments without echoing input', () => {
  assert.equal(run('copy', 'invalid-sensitive-input', '', 'invalid connection settings'), '');
  assert.equal(run('unexpected-input', '', '', 'expected copy or verify'), '');
});

// Opt in with two empty disposable loopback databases, Redis 7.4 then Valkey 8.1.
const { REDIS_COPY_TEST_FROM: from, REDIS_COPY_TEST_TO: to } = runtimeEnv.source;
it('round trips binary values, absolute expirations, stream history and pending deliveries', {
  skip: !from || !to,
}, async t => {
  if (!from || !to) return;
  for (const url of [from, to]) {
    assert.equal(new URL(url).hostname, '127.0.0.1');
    assert.equal(new URL(url).search, '');
  }
  const source = new Redis(from);
  const target = new Redis(to);
  t.after(() => { source.disconnect(); target.disconnect(); });
  for (const database of [source, target]) assert.equal(await database.dbsize(), 0);
  const prefix = randomUUID();
  const keys = Array.from({ length: 9 }, (_, i) => Buffer.concat([Buffer.from(prefix), Buffer.from([0, 255, i])]));
  const [str, hash, list, set, zset, stream, empty, extra, expiring] = keys;
  const a = Buffer.from([0, 255]), b = Buffer.from([0, 254]);
  const deadline = Date.now() + 600_000;
  try {
    await source.hset(expiring, a, b);
    await source.call('HPEXPIRE', expiring, 600_000, 'FIELDS', 1, a);
    run('copy', from, to, 'hash field expiry or concurrent change');
    assert.equal(await target.dbsize(), 0);
    await source.del(expiring);
    const [supportsExpiry] = await target.call('COMMAND', 'INFO', 'HPEXPIRE') as unknown[];
    if (supportsExpiry) {
      await target.hset(expiring, a, b);
      await target.call('HPEXPIRE', expiring, 600_000, 'FIELDS', 1, a);
      run('copy', to, from, 'hash field expiry or concurrent change');
      assert.equal(await source.dbsize(), 0);
      await target.del(expiring);
    }
    await source.set(str, a, 'PXAT', deadline);
    await source.hset(hash, a, b, b, a);
    await source.rpush(list, b, a, b);
    await source.sadd(set, b, a);
    await source.zadd(zset, '-inf', b, '0.12345678901234567', a);
    await source.xadd(stream, '1-0', b, a);
    await source.xadd(stream, '2-0', a, b, a, a);
    await source.xgroup('CREATE', stream, a, '0');
    await source.xreadgroup('GROUP', a, b, 'STREAMS', stream, '>');
    await source.xclaim(stream, a, b, 0, '2-0', 'RETRYCOUNT', 7);
    await source.xdel(stream, '1-0');
    await source.xgroup('CREATECONSUMER', stream, a, a);
    await source.xgroup('CREATE', empty, b, '0', 'MKSTREAM');
    const report = run('copy', from, to);
    assert.deepEqual(JSON.parse(report.split('\n')[1]).counts,
      { string: 1, hash: 1, list: 1, set: 1, zset: 1, stream: 2 });
    assert.equal(await target.pexpiretime(str), deadline);
    assert.deepEqual(await target.hmgetBuffer(hash, a, b), [b, a]);
    assert.deepEqual(await target.lrangeBuffer(list, 0, -1), [b, a, b]);
    assert.equal((await target.xpending(stream, a) as unknown[])[0], 2);
    run('copy', from, to, 'target must be empty');
    await target.set(extra, a);
    run('verify', from, to, 'key sets differ');
    assert.deepEqual(await target.getBuffer(extra), a);
    await target.del(extra);
    await target.persist(str);
    run('verify', from, to, 'expiration times differ');
    await target.set(str, b, 'PXAT', deadline);
    run('verify', from, to, 'contents differ');
    await target.del(str);
    await target.sadd(str, a);
    run('verify', from, to, 'types differ');
    await target.set(str, a, 'PXAT', deadline);
    await source.del(...keys);
    assert.equal(run('copy', to, from).split('\n')[0], '{"copied":7}');
    run('verify', from, to);
  } finally {
    await Promise.all([source.del(...keys), target.del(...keys)]);
  }
});
