import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { AmrIdentityClient, AmrOneTapError } from '../../src/auth/amr-identity.ts';
import { createCloudNodeLens, createIdentityFetch } from '../../src/infra/node-lens.ts';

const detail = 'fixture-token test@example.invalid fixture-account';
const ticket = { authUserId: 'fixture-account', appUserId: 'fixture-app', sessionProof: 'fixture-token' };

function client(fetcher: typeof fetch, logs: unknown[]) {
  return new AmrIdentityClient({
    apiUrl: 'https://example.invalid',
    internalToken: 'fixture-token',
    oneTapApiUrl: 'https://example.invalid',
    oneTapInternalToken: 'fixture-token',
    logger: { warn: (...args) => logs.push(args) },
    fetcher,
  });
}

test('One Tap transport failure has a bounded diagnostic and no nested exception', async () => {
  const logs: unknown[] = [];
  const identity = client(async () => { throw new Error(detail); }, logs);
  await assert.rejects(identity.createOneTapHandoffTicket(ticket), (error) => {
    assert.ok(error instanceof AmrOneTapError);
    assert.equal(error.status, 503);
    assert.equal(error.code, 'AUTH_UNAVAILABLE');
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(inspect([logs, error], { depth: null }), /fixture-|test@/);
    assert.match(JSON.stringify(logs), /"diagnosticId":"[a-f0-9-]{36}"/);
    assert.match(JSON.stringify(logs), /"reason":"transport"/);
    return true;
  });
});

for (const [status, code, expectedStatus, expectedCode] of [
  [400, 'CHALLENGE_INVALID', 400, 'CHALLENGE_INVALID'],
  [401, 'SESSION_PROOF_INVALID', 401, 'SESSION_PROOF_INVALID'],
  [403, 'ACCOUNT_BANNED', 403, 'ACCOUNT_BANNED'],
  [404, 'USER_NOT_FOUND', 404, 'USER_NOT_FOUND'],
  [409, 'LINK_CONFIRM_REQUIRED', 409, 'LINK_CONFIRM_REQUIRED'],
  [503, 'ONE_TAP_UNAVAILABLE', 503, 'ONE_TAP_UNAVAILABLE'],
  [502, 'UNKNOWN', 503, 'AUTH_UNAVAILABLE'],
  [403, 'fixture-account', 403, 'FORBIDDEN'],
] as const) {
  test(`One Tap HTTP ${status} retains only fixed diagnostics for ${code}`, async () => {
    const logs: unknown[] = [];
    const identity = client(async () => Response.json({ code, message: detail, error: detail }, { status }), logs);
    await assert.rejects(identity.createOneTapHandoffTicket(ticket), (error) => {
      assert.ok(error instanceof AmrOneTapError);
      assert.equal(error.status, expectedStatus);
      assert.equal(error.code, expectedCode);
      assert.doesNotMatch(inspect([logs, error, error.toJSON()], { depth: null }), /fixture-|test@/);
      return true;
    });
  });
}

test('identity POST spans retain timing and HTTP status across failures', async (t) => {
  const traces: string[] = [];
  const lens = createCloudNodeLens({
    role: 'api',
    version: 'test',
    config: { NODE_ENV: 'test', OTEL_TRACES_SAMPLE_RATE: 1, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://collector.invalid' },
    otlpOverrides: {
      flushIntervalMs: 0,
      fetchImpl: async (_, init) => {
        traces.push(String(init?.body));
        return new Response('{}');
      },
    },
  });
  t.after(() => lens.shutdown());
  let calls = 0;
  const base: typeof fetch = async () => {
    if (++calls === 1) throw new Error(detail);
    return Response.json({ error: detail }, { status: 502 });
  };
  const identity = client(createIdentityFetch(lens, base), []);
  await lens.withContext({ traceId: 'a'.repeat(32) }, async () => {
    for (let i = 0; i < 2; i++) await assert.rejects(identity.createOneTapHandoffTicket(ticket), AmrOneTapError);
  });
  await lens.flush({ timeoutMs: 2000 });
  const exported = traces.join('');
  assert.equal(exported.match(/amr-identity POST/g)?.length, 2);
  assert.match(exported, /http.response.status_code.*502/);
  assert.match(exported, /startTimeUnixNano.*endTimeUnixNano/);
  assert.doesNotMatch(exported, /fixture-|test@/);
});
