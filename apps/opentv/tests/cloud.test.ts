import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import * as oidc from 'openid-client';
import { Pool } from 'pg';
import { cloudApp } from '../server/cloud/routes/index.ts';
import { safeReturnTo } from '../server/cloud/auth/oidc.ts';
import { inspectDue } from '../server/cloud/workers/gen/orders.ts';
import { amr, digest } from '../server/cloud/auth/amr.ts';
import { blobKey, storage } from '../server/cloud/storage/index.ts';
import { cloudPrefix, remoteMcpPath, smallUploadLimit, validUpload } from '../shared/cloud-contracts.ts';
import { cloudFeatures } from '../shared/cloud-features.ts';

const env = { AMR_API_INTERNAL_URL: 'http://vela-api', AMR_INTERNAL_TOKEN: 'synthetic' };
const actor = { workspaceId: 'team', memberId: 'member', role: 'reviewer', appUserId: 'user', writable: true };

test('cloud capabilities and upload boundaries', async () => {
  assert.equal(cloudPrefix, '/api/opentv');
  assert.equal(remoteMcpPath, '/api/opentv/mcp');
  assert.equal(cloudFeatures.RemoteMcp, true);
  assert.equal(cloudFeatures.YtDlpScrape, false);
  assert.equal(validUpload({ sizeBytes: smallUploadLimit }), true);
  assert.equal(validUpload({ sizeBytes: smallUploadLimit, sha256: digest('x') }), false);
  assert.equal(validUpload({ sizeBytes: smallUploadLimit - 1, sha256: digest('x') }), true);
  assert.throws(() => blobKey('../other', digest('x')));
  for (const ttl of ['120', 'invalid', '1800']) {
    const store = storage({ S3_BUCKET: 'bucket', S3_REGION: 'us-east-1', S3_PRESIGN_GET_TTL_SEC: ttl },
      { credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' } });
    const url = new URL(await store.signGet(blobKey('team', digest('x'))));
    assert.equal(url.searchParams.get('X-Amz-Expires'), ttl === '1800' ? ttl : '900');
    store.client.destroy();
  }
});

test('submit and fingerprint use the same trusted scope and key without user credentials', async () => {
  const body = JSON.stringify({ model: 'paid-model' });
  const calls: Request[] = [];
  const api = amr(env, async (url, init) => {
    calls.push(new Request(url, init));
    return new Response(null, { status: 403 });
  });
  assert.equal((await api.submit(actor, 'key', body)).status, 403);
  await api.receipt(actor, 'key', digest(body));
  assert.equal(await calls[0].text(), body);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[1].method, 'GET');
  assert.equal(new URL(calls[1].url).searchParams.get('fingerprint'), digest(body));
  for (const req of calls) {
    assert.equal(req.url.split('?')[0], 'http://vela-api/api/v1/media/videos/tasks');
    assert.equal(req.redirect, 'error');
    assert.equal(req.headers.get('authorization'), null);
    assert.equal(req.headers.get('x-workspace-team-id'), actor.workspaceId);
    assert.equal(req.headers.get('x-workspace-member-id'), actor.memberId);
    assert.equal(req.headers.get('x-workspace-role'), actor.role);
    assert.equal(req.headers.get('idempotency-key'), 'key');
    assert.equal(req.headers.get('x-internal-token'), env.AMR_INTERNAL_TOKEN);
  }
});

test('Pilot requires a separate service secret and a bound OpenTV grant', async () => {
  const secret = 's'.repeat(32);
  const api = amr({ ...env, OPENTV_PILOT_SERVICE_TOKEN: secret }, async (url, init) => {
    const headers = new Request(url, init).headers;
    assert.equal(headers.get('x-opentv-pilot-service-token'), secret);
    assert.equal(headers.has('x-internal-token'), false);
    assert.equal(headers.has('authorization'), false);
    return Response.json({ id: 'otv_test', actor: 'user', workspace: 'team' });
  });
  assert.equal((await api.pilot(actor)).id, 'otv_test');
  await assert.rejects(amr({ ...env, OPENDESIGN_PILOT_SERVICE_TOKEN: secret }).pilot(actor), /Dedicated/);
  await assert.rejects(amr({ ...env, OPENTV_PILOT_SERVICE_TOKEN: secret, OPENDESIGN_PILOT_SERVICE_TOKEN: secret })
    .pilot(actor), /Dedicated/);
});

const releaseId = 'b8855df3-a1d9-4688-9f49-c23b9079cffb';

function routes(t: TestContext) {
  const db = new Pool();
  const store = storage({ S3_BUCKET: 'fixture', S3_REGION: 'us-east-1' });
  t.after(() => db.end());
  t.after(() => store.client.destroy());
  const query = t.mock.method(db, 'query', async () => ({ rows: [{ snapshot: { title: 'Story' } }] }));
  const app = (overrides: NodeJS.ProcessEnv = {}) => cloudApp(db, amr(env), store, {
    APP_PUBLIC_ORIGIN: 'https://app.invalid', INTERACTIVE_PREVIEW_PUBLIC_ORIGIN: 'https://preview.invalid',
    OIDC_CLIENT_ID: 'fixture', OIDC_CLIENT_SECRET: 'fixture', OIDC_ISSUER: 'https://auth.invalid',
    OIDC_CALLBACK_URL: 'https://app.invalid/auth/callback', SESSION_SECRET: 'a'.repeat(32), ...overrides,
  });
  return { app, query };
}

test('preview host variants serve only public releases and never enter OIDC', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected discovery'); });
  const app = routes(t).app();
  for (const host of ['PREVIEW.invalid', 'preview.invalid:443', 'Preview.Invalid.:443']) {
    for (const path of ['/api/health/live', '/auth/login?workspaceId=ws', '/auth/callback']) {
      const response = await app.request(path, { headers: { host } });
      assert.equal(response.status, 404, host + path);
      assert.equal(response.headers.has('set-cookie'), false);
    }
    const view = await app.request('/r/' + releaseId, { headers: { host } });
    assert.equal(view.status, 200);
    assert.deepEqual(await view.json(), { title: 'Story' });
  }
  assert.equal(request.mock.callCount(), 0);
});

test('a port change cannot expose app routes on the preview hostname or isolate cookies', async t => {
  const { app } = routes(t);
  assert.throws(() => app({ INTERACTIVE_PREVIEW_PUBLIC_ORIGIN: 'https://app.invalid:8443' }), /Separate preview/);
  const client = app({ INTERACTIVE_PREVIEW_PUBLIC_ORIGIN: 'https://preview.invalid:8443' });
  const headers = { host: 'preview.invalid:443' };
  assert.equal((await client.request('/api/health/live', { headers })).status, 404);
  assert.equal((await client.request('/r/' + releaseId, { headers })).status, 404);
  assert.equal((await client.request('/r/' + releaseId, { headers: { host: 'preview.invalid:8443' } })).status, 200);
});

test('missing or malformed Host fails closed while app and pod probes remain available', async t => {
  const app = routes(t).app();
  const live = '/api/health/live';
  assert.equal((await app.request(live)).status, 400);
  for (const host of ['preview.invalid@app.invalid', 'preview.invalid:99999', 'preview.invalid/path', 'a,b']) {
    assert.equal((await app.request(live, { headers: { host } })).status, 400);
  }
  for (const host of ['app.invalid', '127.0.0.1:8080', '[::1]:8080']) {
    assert.equal((await app.request(live, { headers: { host } })).status, 200);
  }
});

test('preview rejects malformed UUIDs before querying and compares the UUID primary key directly', async t => {
  const { app, query } = routes(t);
  const client = app();
  const headers = { host: 'preview.invalid' };
  assert.equal((await client.request('/r/' + '-'.repeat(36), { headers })).status, 404);
  assert.equal(query.mock.callCount(), 0);
  assert.equal((await client.request('/r/' + releaseId, { headers })).status, 200);
  const [sql, params] = query.mock.calls[0].arguments;
  assert.match(String(sql), /release_id = \$1::uuid AND revoked_at IS NULL/);
  assert.deepEqual(params, [releaseId]);
});

test('OIDC accepts a trailing slash on the public origin but rejects a different callback origin', t => {
  const { app } = routes(t);
  assert.doesNotThrow(() => app({ APP_PUBLIC_ORIGIN: 'https://app.invalid/' }));
  assert.throws(() => app({ OIDC_CALLBACK_URL: 'https://other.invalid/auth/callback' }), /Invalid OIDC/);
});

test('inspection reports a failed request only after the sibling receipt is persisted', async t => {
  const db = new Pool();
  t.after(() => db.end());
  const rows = [
    { ...actor, task_id: 'failed-request', status: 'running' },
    { ...actor, task_id: null, idempotency_key: 'key', request_body_sha256: digest('body'), status: 'submitting' },
  ];
  const writes: unknown[] = [];
  t.mock.method(db, 'query', async (_sql: string, params?: unknown[]) => {
    if (params) writes.push(params);
    return { rows };
  });
  const api = amr(env, async url => {
    if (String(url).endsWith('/failed-request')) throw new Error('AMR timeout');
    await setImmediate();
    return Response.json({ task_id: 'accepted', status: 'queued' });
  });
  await assert.rejects(inspectDue(db, api), /AMR timeout/);
  assert.deepEqual(writes, [['key', 'accepted', 'queued', 'submitting']]);
});

test('cancelling order persists recovered task_id without leaving cancelling state', async t => {
  const db = new Pool();
  t.after(() => db.end());
  const rows = [
    { ...actor, task_id: null, idempotency_key: 'cancel-key', request_body_sha256: digest('body'), status: 'cancelling' },
  ];
  const writes: Array<{ sql: string; params?: unknown[] }> = [];
  t.mock.method(db, 'query', async (sql: string, params?: unknown[]) => {
    if (params) writes.push({ sql, params });
    return { rows };
  });
  const api = amr(env, async () => Response.json({ task_id: 'remote-123', status: 'queued' }));
  assert.equal(await inspectDue(db, api), 1);
  assert.equal(writes.length, 1);
  assert.match(writes[0].sql, /SET task_id\s*=\s*\$2/);
  assert.deepEqual(writes[0].params?.slice(0, 2), ['cancel-key', 'remote-123']);
});

function signHs256Jwt(payload: Record<string, unknown>, secret: string) {
  const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const header = encode({ alg: 'HS256', typ: 'JWT' });
  const body = encode(payload);
  const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

test('OIDC callback verifies HS256 ID token, supports deep-link returnTo, no-default-workspace, and account switch', async t => {
  assert.equal(safeReturnTo('/projects/p1?tab=canvas#n1'), '/projects/p1?tab=canvas#n1');
  assert.equal(safeReturnTo('//evil.example/phish'), '/');
  assert.equal(safeReturnTo('https://evil.example/phish'), '/');

  const clientId = 'opentv-web';
  const clientSecret = 'hs256-test-client-secret-32-chars!';
  let currentNonce = '';
  let useBadSig = false;
  let issuerUrl = '';

  const idp = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', issuerUrl);
    if (reqUrl.pathname === '/.well-known/openid-configuration') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        issuer: issuerUrl,
        authorization_endpoint: issuerUrl + '/authorize',
        token_endpoint: issuerUrl + '/token',
        id_token_signing_alg_values_supported: ['HS256'],
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
      }));
      return;
    }
    if (reqUrl.pathname === '/token' && req.method === 'POST') {
      const now = Math.floor(Date.now() / 1000);
      const idToken = signHs256Jwt({
        iss: issuerUrl,
        sub: 'auth-user-1',
        aud: clientId,
        nonce: currentNonce,
        iat: now,
        exp: now + 300,
      }, useBadSig ? 'wrong-secret' : clientSecret);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'at', token_type: 'Bearer', id_token: idToken }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolve => idp.listen(0, '127.0.0.1', resolve));
  t.after(() => { idp.close(); });
  const addr = idp.address();
  assert.ok(addr && typeof addr !== 'string');
  issuerUrl = `http://127.0.0.1:${addr.port}`;

  const db = new Pool();
  const store = storage({ S3_BUCKET: 'fixture', S3_REGION: 'us-east-1' });
  t.after(() => db.end());
  t.after(() => store.client.destroy());
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  t.mock.method(db, 'query', async (sql: string, params?: unknown[]) => {
    queries.push({ sql, params });
    return { rows: [] };
  });

  const api = amr(env, async () => Response.json({
    authUserId: 'auth-user-1',
    appUserId: 'app-user-1',
    status: 'active',
    active: true,
    workspace: null,
  }));

  const app = cloudApp(db, api, store, {
    APP_PUBLIC_ORIGIN: 'https://app.invalid',
    INTERACTIVE_PREVIEW_PUBLIC_ORIGIN: 'https://preview.invalid',
    OIDC_CLIENT_ID: clientId,
    OIDC_CLIENT_SECRET: clientSecret,
    OIDC_ISSUER: issuerUrl,
    OIDC_CALLBACK_URL: 'https://app.invalid/auth/callback',
    SESSION_SECRET: 'a'.repeat(32),
  }, { execute: [oidc.allowInsecureRequests] });

  // 1. Valid HS256 login without workspaceId + deep link returnTo + account switch (prior session revoked)
  const loginRes = await app.request('/auth/login?returnTo=%2Fprojects%2Fp1%3Ftab%3D1', { headers: { host: 'app.invalid' } });
  assert.equal(loginRes.status, 302);
  const authLocation = new URL(loginRes.headers.get('location')!);
  currentNonce = authLocation.searchParams.get('nonce')!;
  const state = authLocation.searchParams.get('state')!;
  const txSetCookie = loginRes.headers.get('set-cookie')!.split(';')[0];

  const cbRes = await app.request(`/auth/callback?code=ok&state=${encodeURIComponent(state)}`, {
    headers: { host: 'app.invalid', cookie: `${txSetCookie}; __Host-opentv=old-session-secret` },
  });
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get('location'), '/projects/p1?tab=1');
  assert.match(cbRes.headers.get('set-cookie') ?? '', /__Host-opentv=/);
  assert.ok(queries.some(q => /UPDATE tv_auth_sessions SET revoked_at/.test(q.sql)));
  const insertCall = queries.find(q => /INSERT INTO tv_auth_sessions/.test(q.sql));
  assert.ok(insertCall);
  assert.equal(insertCall.params?.[3], null);

  // 2. Tampered HS256 signature must be rejected (403, not 503)
  useBadSig = true;
  const login2 = await app.request('/auth/login', { headers: { host: 'app.invalid' } });
  const loc2 = new URL(login2.headers.get('location')!);
  currentNonce = loc2.searchParams.get('nonce')!;
  const tx2 = login2.headers.get('set-cookie')!.split(';')[0];
  const cb2 = await app.request(`/auth/callback?code=ok&state=${encodeURIComponent(loc2.searchParams.get('state')!)}`, {
    headers: { host: 'app.invalid', cookie: tx2 },
  });
  assert.equal(cb2.status, 403);
});
