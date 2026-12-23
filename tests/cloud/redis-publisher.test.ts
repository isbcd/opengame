import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { it, type TestContext } from 'node:test';
import { Redis } from 'ioredis';
import { RedisEventBus } from '../../src/infra/redis.ts';

function publisher(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(Math, 'random', () => 0);
  t.mock.method(Redis.prototype, 'connect', async () => {});
  const bus = new RedisEventBus('redis://127.0.0.1');
  const { pub, sub } = bus as unknown as { pub: Redis; sub: Redis };
  pub.status = 'ready';
  t.mock.method(pub, 'quit', async () => 'OK');
  t.mock.method(sub, 'quit', async () => 'OK');
  const disconnect = t.mock.method(pub, 'disconnect', () => {});
  const subscriber = t.mock.method(sub, 'disconnect', () => {});
  const info = t.mock.method(pub, 'info', async () => 'role:slave\r\n');
  async function tick(ms: number) {
    t.mock.timers.tick(ms);
    await setImmediate();
  }
  return { info, tick, disconnect, subscriber, bus };
}

it('backs off and caps publisher reconnects on stale DNS without disrupting subscriptions', async t => {
  const { info, tick, disconnect, subscriber, bus } = publisher(t);
  for (const ms of [2000, 4000, 8000, 16000]) await tick(ms);
  assert.equal(disconnect.mock.callCount(), 4);
  await tick(59999);
  assert.equal(info.mock.callCount(), 4);
  info.mock.mockImplementation(async () => 'role:master\r\n');
  await tick(1);
  await tick(2000);
  assert.equal(info.mock.callCount(), 6);
  assert.equal(disconnect.mock.callCount(), 4);
  assert.equal(subscriber.mock.callCount(), 0);
  await bus.close();
  await tick(60000);
  assert.equal(info.mock.callCount(), 6);
});

it('ignores failed, incomplete, late and post-close role probes', async t => {
  const { info, tick, disconnect, bus } = publisher(t);
  info.mock.mockImplementationOnce(async () => { throw new Error('INFO unavailable'); });
  await tick(2000);
  info.mock.mockImplementationOnce(async () => 'other_role:slave\r\n');
  await tick(2000);
  const late = Promise.withResolvers<string>();
  info.mock.mockImplementationOnce(() => late.promise);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  await tick(2000);
  now = 1500;
  late.resolve('role:slave\r\n');
  await setImmediate();
  const pending = Promise.withResolvers<string>();
  info.mock.mockImplementationOnce(() => pending.promise);
  await tick(2000);
  await bus.close();
  pending.resolve('role:slave\r\n');
  await tick(60000);
  assert.equal(info.mock.callCount(), 4);
  assert.equal(disconnect.mock.callCount(), 0);
});
