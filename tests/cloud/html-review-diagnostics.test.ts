import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createLogger } from '../../src/infra/logger.ts';
import { createFeishuReviewRoutes } from '../../src/routes/html-community/feishu-review.ts';
import { config, payload, settings, signed } from './html-review.fixture.ts';

test('Feishu rejection logs contain only fixed reasons and missing or mistyped schema paths', async () => {
  const logs: string[] = [];
  const logger = createLogger({ sink: (_, line) => logs.push(line) });
  const route = createFeishuReviewRoutes(config, async () => assert.fail('unexpected moderation'), logger);
  const data = payload({ submissionId: randomUUID(), version: 'a'.repeat(64) }, randomUUID(), 'approved');
  const { event, header } = data;
  const check = async (request: RequestInit, reason: string | string[], fields?: string[]) => {
    logs.length = 0;
    const response = await route.request('/feishu', request);
    assert.equal(response.status, 403);
    assert.equal(await response.text(), '');
    assert.equal(logs.length, 1);
    const { ts, ...record } = JSON.parse(logs[0]!);
    assert.equal(new Date(ts).toISOString(), ts);
    const allowed = Array.isArray(reason) ? reason : [reason];
    assert.ok(allowed.includes(record.reason));
    assert.deepEqual(record, {
      level: 'warn', msg: 'html_review_callback_rejected', reason: record.reason, ...(fields ? { fields } : {}),
    });
  };

  const req = signed(data);
  const withHeaders = (overrides: Record<string, string>) => ({ ...req, headers: { ...req.headers, ...overrides } });
  await check({ ...req, headers: {} }, 'missing_signature');
  await check(withHeaders({ 'X-Lark-Request-Nonce': '' }), 'bad_nonce');
  await check(withHeaders({ 'X-Lark-Request-Timestamp': randomUUID() }), 'bad_timestamp');
  await check(signed(data, { seconds: -600 }), 'expired_timestamp');
  await check(withHeaders({ 'X-Lark-Signature': randomUUID() }), 'bad_signature');
  await check(signed(data, { plaintext: true }), 'bad_envelope');
  await check({ method: 'POST', body: randomUUID() }, 'bad_envelope');
  await check({ method: 'POST', body: JSON.stringify({ encrypt: randomUUID() }) }, 'bad_envelope');

  // A wrong key can fail during decryption or when parsing the resulting bytes.
  await check(signed(data, { wrongKey: true }), ['decrypt_failed', 'bad_payload']);

  const challenge = { type: 'url_verification', challenge: randomUUID(), token: settings.token };
  await check(signed({ ...challenge, [randomUUID()]: randomUUID() }), 'bad_shape');
  await check(signed({ ...challenge, token: randomUUID() }), 'token');
  await check(signed({ ...data, header: { ...header, token: randomUUID() } }), 'token');
  await check(signed({ ...data, header: { ...header, app_id: randomUUID() } }), 'app');
  await check(signed({ ...data, event: { ...event, context: { ...event.context, open_chat_id: randomUUID() } } }), 'chat');
  await check(signed({ ...data, event: {
    operator: {}, context: null, action: { value: JSON.stringify(event.action.value) },
  } }), 'bad_shape', ['event.operator.open_id', 'event.context', 'event.action.tag', 'event.action.value']);
  await check(signed({ ...data, event: {
    ...event, action: { ...event.action, tag: randomUUID() },
  } }), 'bad_shape');

  logs.length = 0;
  assert.equal((await route.request('/feishu', signed(challenge))).status, 200);
  const visitor = signed({ ...data, event: { ...event, operator: { open_id: randomUUID() } } });
  assert.equal((await route.request('/feishu', visitor)).status, 200);
  assert.deepEqual(logs, []);
});
