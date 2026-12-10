// What may be logged or reported about a failure (OPEND-6849): plain IDs and codes as they are, credentials, e-mail
// addresses, URLs and free text never.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseConfig } from '../../src/infra/config.ts';
import { createCloudNodeLens, lensLogContextProvider } from '../../src/infra/node-lens.ts';
import {
  redactSensitiveId,
  redactedId,
  safeCode,
  safeCorrelationId,
  safeErrorSummary,
  safeLogDetail,
  safeStackFrames,
} from '../../src/observability/safe-fields.ts';

const PROMPT = 'PRIVATE-PROMPT-6849 hide the key under level 3';
const GRANT = `amr-grant-${'g'.repeat(43)}`;
const TICKET = `amr-tmp-${'t'.repeat(40)}`;
const JWT = `eyJ${'a'.repeat(20)}.${'b'.repeat(20)}.${'c'.repeat(20)}`;
const SIGNATURE = 'SIG6849SIGNATUREVALUE';
const PLAIN_IDS = [
  'og-turn:7d1c2a90-4a0e-4b7c-9f1e-2c3d4e5f6a7b:req-1',
  '7d1c2a90-4a0e-4b7c-9f1e-2c3d4e5f6a7b',
  's-1',
  'req_turn_6849',
  'turn_0123456789abcdef',
  'task-123456789',
];

describe('safe log and report fields (OPEND-6849)', () => {
  it('keeps plain IDs, with colons, as they are and replaces anything sensitive or malformed by a stable hash', () => {
    for (const id of PLAIN_IDS) {
      assert.equal(safeCorrelationId(id), id, id);
      assert.equal(redactSensitiveId(id), id, id);
    }
    assert.equal(safeCorrelationId(42), '42');
    assert.equal(safeCorrelationId(undefined), undefined);
    assert.equal(safeCorrelationId(''), undefined);

    const sensitive = [
      GRANT, TICKET, JWT, `og-turn:chat-1:${GRANT}`, 'someone@example.com', 'https://example.com/x', 'sk-live_abcdefgh123',
      `ghp_${'x'.repeat(30)}`, `AKIA${'A'.repeat(16)}`,
    ];
    for (const value of sensitive) {
      assert.match(String(safeCorrelationId(value)), /^redacted:[0-9a-f]{16}$/, value);
      assert.equal(safeCorrelationId(value), redactedId(value), 'the same value always gives the same hash');
      assert.equal(redactSensitiveId(value), redactedId(value), value);
    }
    assert.notEqual(redactedId(GRANT), redactedId(TICKET));
    for (const malformed of [`chat with ${PROMPT}`, 'x'.repeat(300), 'a\nb']) {
      assert.match(String(safeCorrelationId(malformed)), /^redacted:[0-9a-f]{16}$/);
    }
    assert.equal(redactSensitiveId('has spaces but no secret'), 'has spaces but no secret', 'header IDs are only checked for secrets');
  });

  it('keeps short lower-case codes and drops free text and credentials', () => {
    assert.equal(safeCode('MODEL_ERROR'), 'model_error');
    assert.equal(safeCode('57P01'), '57p01');
    assert.equal(safeCode('upstream_unavailable'), 'upstream_unavailable');
    for (const value of [PROMPT, `${PROMPT} ${GRANT}`, GRANT.replaceAll('-', '_'), 'sk_live_abcdefgh', 'x'.repeat(65), 42]) {
      assert.equal(safeCode(value), undefined, String(value));
    }
  });

  it('reduces an error to its name and code, and its stack to frames that point at code', () => {
    const error = Object.assign(new Error(`Failing row contains (${PROMPT}, ${GRANT})\nCookie: session=COOKIE-6849`), { code: '23505' });
    error.stack = [
      `Error: Failing row contains (${PROMPT}, ${GRANT})`,
      'Cookie: session=COOKIE-6849',
      '    at saveChat (file:///app/gateway/super-agent.ts?v=QUERY6849:10:5)',
      `    at uploadObject (https://bucket.example.test/object?X-Amz-Signature=${SIGNATURE}:1:2)`,
      `    at withGrant (/app/src/grants.ts:3:4) ${GRANT}`,
      '    at node:internal/process/task_queues:95:5',
      '    at async persist (/app/gateway/super-agent.ts:20:7)',
    ].join('\n');
    assert.deepEqual(safeErrorSummary(error), { errorName: 'Error', errorCode: '23505' });
    assert.deepEqual(safeErrorSummary('just text'), {});
    assert.deepEqual(safeStackFrames(error), [
      '    at saveChat (file:///app/gateway/super-agent.ts:10:5)',
      '    at node:internal/process/task_queues:95:5',
      '    at async persist (/app/gateway/super-agent.ts:20:7)',
    ]);
    assert.deepEqual(safeStackFrames('not an error'), []);
  });

  it('reduces a service log line to IDs, codes and redacted error text', () => {
    const detail = safeLogDetail({
      chatId: 'chat-1',
      requestId: `og-turn:chat-1:${GRANT}`,
      sessionId: 's-1',
      reason: `${PROMPT} ${GRANT}`,
      state: 'failed',
      code: 'not_found',
      cancel: 'gone',
      error: `stream failed with Cookie: session=COOKIE-6849 at https://pilot.example.test/v1/x?sig=${SIGNATURE} for ${GRANT}`,
      after: '12',
      attempt: 2,
      retried: true,
      nested: { prompt: PROMPT },
      missing: undefined,
    });
    assert.equal(detail.chatId, 'chat-1');
    assert.equal(detail.requestId, redactedId(`og-turn:chat-1:${GRANT}`));
    assert.equal(detail.sessionId, 's-1');
    assert.deepEqual([detail.reason, detail.state, detail.code, detail.cancel], ['other', 'failed', 'not_found', 'gone']);
    assert.deepEqual([detail.after, detail.attempt, detail.retried], ['12', 2, true]);
    assert.equal('nested' in detail, false);
    assert.equal('missing' in detail, false);
    assert.match(String(detail.error), /^stream failed with Cookie: \[redacted\]/);
    const text = JSON.stringify(detail);
    for (const secret of [PROMPT, GRANT, 'COOKIE-6849', SIGNATURE]) assert.ok(!text.includes(secret), secret);
    assert.equal(safeLogDetail({ reason: 'rate_limited' }).reason, 'rate_limited', 'a Pilot reason code is kept');
    assert.deepEqual(safeLogDetail(undefined), {});
  });

  it('logs request and session IDs from Lens as they are unless they look like a credential (API and workers)', () => {
    const config = parseConfig({
      NODE_ENV: 'test',
      WORKER_ROLE: 'api',
      AUTH_MODE: 'dev',
      MODEL_GATEWAY_MODE: 'mock',
      DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/openmotion',
      REDIS_URL: 'redis://127.0.0.1:6379',
      S3_ENDPOINT: 'http://127.0.0.1:9000',
      S3_BUCKET: 'openmotion',
    });
    const lens = createCloudNodeLens({ role: 'worker-media', config, version: 'test' });
    const fields = lensLogContextProvider(lens);
    const plain = 'og-turn:7d1c2a90-4a0e-4b7c-9f1e-2c3d4e5f6a7b:req-1';
    const kept = lens.withContext({ requestId: plain, sessionId: 'sess_6849' }, () => fields());
    assert.deepEqual([kept.request_id, kept.session_id], [plain, 'sess_6849']);
    const redacted = lens.withContext({ requestId: GRANT, sessionId: JWT }, () => fields());
    assert.deepEqual([redacted.request_id, redacted.session_id], [redactedId(GRANT), redactedId(JWT)]);
    assert.ok(redacted.trace_id, 'the trace is still there');
  });
});
