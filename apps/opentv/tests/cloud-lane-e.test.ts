// Opt in to the disposable postgres:16-alpine instance, never ambient PG credentials.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import { serve } from '@hono/node-server';
import { Pool } from 'pg';
import { cloudPrefix, workspaceHeader } from '../shared/cloud-contracts.ts';
import { orderedMigrations } from '../server/db/migrate.ts';
import { amr, digest } from '../server/cloud/auth/amr.ts';
import { sessionCookie } from '../server/cloud/auth/session.ts';
import { grantVault, serviceSecret } from '../server/cloud/pilot/grants.ts';
import { cloudApp } from '../server/cloud/routes/index.ts';
import { storage } from '../server/cloud/storage/index.ts';

const secret = () => randomBytes(32).toString('base64url');
const pilotHeader = 'x-opentv-pilot-service-token';
const config = {
  AMR_API_INTERNAL_URL: 'https://amr.invalid',
  AMR_INTERNAL_TOKEN: secret(),
  OPENTV_PILOT_SERVICE_TOKEN: secret(),
  TV_PILOT_SEAL_SECRET: secret(),
  APP_PUBLIC_ORIGIN: 'https://app.invalid',
  INTERACTIVE_PREVIEW_PUBLIC_ORIGIN: 'https://preview.invalid',
  OIDC_CLIENT_ID: 'fixture',
  OIDC_CLIENT_SECRET: 'fixture',
  OIDC_ISSUER: 'https://auth.invalid',
  OIDC_CALLBACK_URL: 'https://app.invalid/auth/callback',
  SESSION_SECRET: secret(),
};
const service = { [pilotHeader]: config.OPENTV_PILOT_SERVICE_TOKEN };
const actor = { workspaceId: 'team', appUserId: 'user', memberId: 'member', role: 'editor', writable: true };
const grant = () => ({
  id: 'otv_' + randomUUID(),
  actor: 'user',
  workspace: 'team',
  expires: new Date(Date.now() + 60000).toISOString(),
  token: 'amr-grant-' + secret(),
});

test('Pilot rejects unconfigured, shared or mixed service keys and authenticates sealed turn bindings', () => {
  const headers = new Headers(service);
  assert.throws(() => serviceSecret({}, headers));
  assert.throws(() => serviceSecret({ ...config, OPENDESIGN_PILOT_SERVICE_TOKEN: service[pilotHeader] }, headers));
  assert.throws(() => serviceSecret(config, new Headers({ ...service, 'x-internal-token': 'mixed' })));
  const vault = grantVault(config.TV_PILOT_SEAL_SECRET);
  const issued = grant();
  const sealed = vault.seal(issued, 'binding');
  assert.equal(sealed.includes(issued.token), false);
  assert.deepEqual(vault.open(sealed, 'binding'), issued);
  assert.throws(() => vault.open(sealed, 'different'));
  sealed[15] ^= 1;
  assert.throws(() => vault.open(sealed, 'binding'));
});

function integrationPort({ env }: Pick<NodeJS.Process, 'env'>) {
  return env.OPENTV_LANE_E_PG_PORT ? Number(env.OPENTV_LANE_E_PG_PORT) : undefined;
}

const port = integrationPort(process);
test(
  'Lane E on PostgreSQL 16',
  { skip: port === undefined && 'set OPENTV_LANE_E_PG_PORT', timeout: 60000 },
  async (t) => {
    assert.ok(port && Number.isInteger(port) && port > 1024 && port < 65536);
    const schema = 'lane_e_' + randomBytes(12).toString('hex');
    const db = new Pool({
      host: '127.0.0.1',
      port,
      database: 'opentv',
      user: 'postgres',
      password: 'local-test-only',
      options: '-c search_path=' + schema,
      connectionTimeoutMillis: 3000,
      max: 16,
    });
    t.after(async () => {
      try {
        await db.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      } finally {
        await db.end();
      }
    });
    const version = (await db.query('SELECT version() AS v')).rows[0].v;
    assert.match(version, /^PostgreSQL 16\./);
    await db.query('CREATE SCHEMA ' + schema);
    const migrations = new URL('../server/db/migrations/', import.meta.url);
    const files = orderedMigrations(await readdir(migrations));
    assert.deepEqual(
      files.slice(0, 8).map((file) => file.slice(0, 4)),
      ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '0008'],
    );
    for (const file of files) await db.query(await readFile(new URL(file, migrations), 'utf8'));
    t.diagnostic(version + ', 0001–0008');
    const cookie = secret();
    await db.query(`INSERT INTO tv_auth_sessions VALUES ($1,'auth','user','team',now()+interval '1 hour')`, [
      digest(cookie),
    ]);
    await db.query(`INSERT INTO tv_projects VALUES ('team','p','member','project'), ('team','other','member','other');
    INSERT INTO tv_canvases(workspace_id,project_id,canvas_id,revision) VALUES
      ('team','p','c',9007199254740993),('team','other','c',1);
    INSERT INTO tv_project_assets VALUES ('team','other','hidden',NULL,'https://example.invalid/hidden')`);
    let active = true;
    let removeDuringEstimate = false;
    let writable = true;
    let issued = grant();
    let revocations = 0;
    let price = 10;
    let paid = 0;
    const clientFetch = globalThis.fetch;
    const upstream = t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(url, init);
      const path = new URL(req.url).pathname;
      assert.equal(req.redirect, 'error');
      if (path.endsWith('/authorizations') || path.endsWith('/authorizations/' + issued.id)) {
        assert.equal(req.headers.get(pilotHeader), service[pilotHeader]);
        assert.equal(req.headers.has('authorization'), false);
        assert.equal(req.headers.has('x-internal-token'), false);
        if (req.method === 'DELETE') {
          assert.deepEqual(await req.json(), { actor: 'user' });
          revocations++;
          return new Response(null, { status: 204 });
        }
        return Response.json(issued, { status: 201 });
      }
      if (path.endsWith('/identity/auth')) {
        assert.equal(new URL(req.url).searchParams.get('workspaceId'), actor.workspaceId);
        assert.equal(req.headers.get('x-internal-token'), config.AMR_INTERNAL_TOKEN);
        return Response.json({
          authUserId: 'auth',
          appUserId: actor.appUserId,
          active,
          status: 'active',
          workspace: {
            workspaceId: actor.workspaceId,
            workspaceMemberId: actor.memberId,
            role: actor.role,
            lifecycleState: 'active',
            effectiveWriteAccess: writable ? 'writable' : 'read_only',
          },
        });
      }
      if (path.endsWith('/pricing/estimate')) {
        if (removeDuringEstimate) active = false;
        assert.equal(req.headers.get('x-workspace-member-id'), 'member');
        const input = await req.json();
        assert.equal(input.mode, 'exact');
        return Response.json({ credits: input.model === 'base' ? 94 : price, exact: true });
      }
      paid++;
      throw new Error('Forbidden network call');
    });
    const api = amr(config, upstream);
    const store = storage({ S3_BUCKET: 'fixture', S3_REGION: 'us-east-1' });
    const app = cloudApp(db, api, store, config);
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    t.after(() => {
      server.close();
      store.client.destroy();
    });
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const root = 'http://127.0.0.1:' + address.port + cloudPrefix;
    const browser = { cookie: sessionCookie + '=' + cookie };
    async function http(path: string, body?: unknown, extra: Record<string, string> = {}, method = 'POST') {
      return clientFetch(root + path, {
        method,
        headers: { ...browser, [workspaceHeader]: 'team', 'Content-Type': 'application/json', ...extra },
        body: JSON.stringify(body),
      });
    }
    async function json(response: Response, status = 200) {
      const data = await response.json();
      assert.equal(response.status, status, JSON.stringify(data));
      return data;
    }
    const tokens = '/projects/p/mcp-tokens';
    const pat = async (canWrite: boolean) => json(await http(tokens, { canWrite }), 201);
    const rpc = (token: string, method: string, params = {}) =>
      http(
        '/mcp',
        { jsonrpc: '2.0', id: 1, method, params },
        { cookie: '', authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream' },
      );
    const call = (token: string, name: string, args: object) => rpc(token, 'tools/call', { name, arguments: args });
    const write = await pat(true);
    const args = { requestId: 'req', canvasId: 'c', expectedRevision: '9007199254740993', node: { id: 'n', data: {} } };

    await t.test('PAT is one-time, read-only, project-scoped, live and immediately revocable', async () => {
      const read = await pat(false);
      const listed = await json(await http(tokens, undefined, {}, 'GET'));
      assert.equal(listed.credentials.length, 2);
      assert.ok(!JSON.stringify(listed).includes(read.token));
      assert.ok(!JSON.stringify(listed).includes(digest(read.token)));
      const saved = (await db.query('SELECT * FROM tv_mcp_credentials WHERE credential_id=$1', [read.credentialId]))
        .rows[0];
      assert.equal(saved.token_sha256, digest(read.token));
      assert.equal(saved.expires_at - saved.created_at, 3600000);
      const init = await rpc(read.token, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      });
      assert.equal(init.headers.has('mcp-session-id'), false);
      assert.ok((await json(init)).result.capabilities.tools);
      const catalog = async (token: string) =>
        (await json(await rpc(token, 'tools/list'))).result.tools.map((tool: { name: string }) => tool.name);
      assert.deepEqual((await catalog(read.token)).sort(), [
        'project_scope',
        'tv_get_canvas',
        'tv_get_node',
        'tv_list_assets',
        'tv_list_models',
      ]);
      assert.equal((await catalog(write.token)).length, 13);
      const denied = await json(await call(read.token, 'tv_add_node', args));
      assert.ok(denied.error || denied.result.isError);
      assert.equal((await db.query('SELECT * FROM tv_mcp_requests')).rowCount, 0);
      assert.equal(
        (await http(tokens, { canWrite: true }, { cookie: '', authorization: 'Bearer ' + read.token })).status,
        403,
      );
      assert.equal((await json(await call(read.token, 'tv_list_assets', {}))).result.content[0].text, '[]');
      writable = false;
      assert.ok(!(await catalog(write.token)).includes('tv_add_node'));
      writable = true;
      active = false;
      assert.equal((await rpc(read.token, 'tools/list')).status, 403);
      active = true;
      assert.equal((await http(tokens + '/' + read.credentialId, undefined, {}, 'DELETE')).status, 204);
      assert.equal((await rpc(read.token, 'tools/list')).status, 403);
    });

    await t.test('parallel writers return 423, replay is exact and stale CAS returns 409', async () => {
      const lock = await db.connect();
      await lock.query('BEGIN');
      await lock.query("SELECT 1 FROM tv_canvases WHERE project_id='p' FOR UPDATE");
      const race = ['a', 'b'].map((requestId) => call(write.token, 'tv_add_node', { ...args, requestId }));
      try {
        const first = await Promise.race(race);
        const conflict = await json(first, 423);
        assert.equal(JSON.parse(conflict.result.content[0].text).error, 'PROJECT_BUSY');
      } finally {
        await lock.query('ROLLBACK');
        lock.release();
      }
      const responses = await Promise.all(race);
      const result = await json(responses.find((r) => r.status === 200)!);
      const receipt = JSON.parse(result.result.content[0].text);
      assert.equal(receipt.revision, '9007199254740994');
      const replay = { ...args, requestId: receipt.requestId };
      assert.deepEqual(await json(await call(write.token, 'tv_add_node', replay)), result);
      assert.equal((await call(write.token, 'tv_add_node', { ...replay, node: { id: 'b', data: {} } })).status, 409);
      const stale = await json(await call(write.token, 'tv_add_node', args), 409);
      assert.equal(JSON.parse(stale.result.content[0].text).error, 'REVISION_CONFLICT');
      assert.equal((await db.query('SELECT * FROM tv_mcp_requests')).rowCount, 1);
      const another = await pat(true);
      assert.equal((await call(another.token, 'tv_add_node', replay)).status, 409);
      await db.query(`INSERT INTO tv_canvases(workspace_id,project_id,canvas_id,revision)
      VALUES ('team','p','second',9007199254740993)`);
      const next = await json(
        await call(write.token, 'tv_add_node', { ...args, canvasId: 'second', requestId: 'second' }),
      );
      assert.equal(JSON.parse(next.result.content[0].text).revision, receipt.revision);
      const { rows } = await db.query('SELECT canvas_id, receipt_revision FROM tv_mcp_requests');
      assert.equal(rows.length, 2);
      assert.equal(new Set(rows.map((r) => `${r.canvas_id}:${r.receipt_revision}`)).size, 2);
    });

    await t.test('Pilot service key, per-turn grant, revoke on success and failure, session termination', async () => {
      const sessions = '/pilot/sessions';
      for (const key of ['', secret()]) {
        assert.equal((await http(sessions, { projectId: 'p' }, key ? { [pilotHeader]: key } : {})).status, 401);
      }
      const unavailable = cloudApp(db, api, store, { ...config, OPENTV_PILOT_SERVICE_TOKEN: undefined });
      const response = await unavailable.request(cloudPrefix + sessions, {
        method: 'POST',
        body: '{}',
        headers: {
          host: 'app.invalid',
          ...browser,
          [workspaceHeader]: 'team',
          'Content-Type': 'application/json',
          ...service,
        },
      });
      assert.equal(response.status, 401);
      const session = await json(await http(sessions, { projectId: 'p' }, service), 201);
      const path = sessions + '/' + session.sessionId;
      const turn = () => http(path + '/turns', { name: 'tv_get_canvas', arguments: { canvasId: 'c' } }, service);
      const fresh = secret();
      await db.query(`INSERT INTO tv_auth_sessions VALUES ($1,'auth','user','team',now()+interval '1 hour')`, [
        digest(fresh),
      ]);
      assert.equal((await http(path + '/turns', {}, { ...service, cookie: sessionCookie + '=' + fresh })).status, 403);
      const read = await json(await turn());
      assert.equal(read.result.graph.nodes.length, 1);
      assert.ok(!JSON.stringify(read).includes(issued.token));
      assert.equal(revocations, 1);
      issued = { ...grant(), expires: new Date(Date.now() - 1000).toISOString() };
      assert.equal((await turn()).status, 403);
      assert.equal(revocations, 2);
      issued = grant();
      const writeTurn = () =>
        http(
          path + '/turns',
          {
            name: 'tv_add_node',
            arguments: {
              ...args,
              canvasId: 'second',
              expectedRevision: '9007199254740994',
              requestId: 'pilot-write',
              node: { id: 'pilot', data: {} },
            },
          },
          service,
        );
      const result = await json(await writeTurn());
      assert.equal(result.result.revision, '9007199254740995');
      assert.equal(revocations, 3);
      issued = grant();
      assert.deepEqual(await json(await writeTurn()), result);
      assert.equal(revocations, 4);
      assert.equal((await http(path, undefined, service, 'DELETE')).status, 204);
      assert.equal((await turn()).status, 403);
    });

    await t.test(
      'unconfirmed, stale or repriced cards cannot queue jobs, concurrent confirmation creates one run',
      async () => {
        const graph = { nodes: ['base', 'small'].map((model) => ({ id: model, data: { model, resolution: '720p' } })) };
        await db.query("UPDATE tv_canvases SET graph=$1 WHERE project_id='p'", [graph]);
        const batch = { canvasId: 'c', batchId: 'batch', expectedRevision: '9007199254740995' };
        const quotes = '/projects/p/quote-confirmations';
        assert.equal((await http(quotes, { ...batch, baselineCost: '10000' })).status, 400);
        const card = await json(await http(quotes, batch));
        assert.equal(card.baselineCost, '104');
        assert.equal(card.retakeCap, '20');
        const path = quotes + '/' + card.quoteId;
        const run = (requestId = 'run') =>
          call(write.token, 'tv_run_workflow', { ...batch, quoteId: card.quoteId, requestId });
        const confirm = () => http(path + '/confirm', batch);
        assert.equal((await run()).status, 409);
        assert.equal(
          (await http(path + '/retakes', { ...batch, targetNodeId: 'small', requestId: 'early' })).status,
          409,
        );
        price++;
        assert.equal((await confirm()).status, 409);
        price--;
        removeDuringEstimate = true;
        assert.equal((await confirm()).status, 403);
        removeDuringEstimate = false;
        active = true;
        assert.equal((await db.query('SELECT * FROM tv_jobs')).rowCount, 0);
        assert.equal(paid, 0);
        const results = await Promise.all([confirm(), confirm()].map(async (r) => json(await r)));
        assert.deepEqual(results[0], results[1]);
        price++;
        const revised = await json(await http(quotes, batch));
        assert.equal((await http(quotes + '/' + revised.quoteId + '/confirm', batch)).status, 409);
        price--;
        assert.equal((await db.query('SELECT * FROM tv_quote_confirmations')).rowCount, 1);
        assert.deepEqual(JSON.parse((await json(await run())).result.content[0].text), results[0]);
        assert.equal((await db.query('SELECT * FROM tv_dag_runs')).rowCount, 1);
        assert.equal((await db.query('SELECT * FROM tv_jobs')).rowCount, 2);
        const retake = (i: number) => http(path + '/retakes', { ...batch, requestId: 'r' + i, targetNodeId: 'small' });
        const responses = await Promise.all(Array.from({ length: 8 }, (_, i) => retake(i)));
        assert.equal(responses.filter((r) => r.status === 200).length, 2);
        const rejected = responses.filter((r) => r.status === 409);
        assert.equal(rejected.length, 6);
        for (const r of rejected) assert.equal((await r.json()).error, 'RETAKE_BUDGET_EXCEEDED');
        const i = responses.findIndex((r) => r.status === 200);
        assert.deepEqual(await json(await retake(i)), await json(responses[i]));
        const changed = await http(path + '/retakes', { ...batch, requestId: 'r' + i, targetNodeId: 'base' });
        assert.equal((await json(changed, 409)).error, 'REQUEST_ID_CONFLICT');
        const {
          rows: [ledger],
        } = await db.query('SELECT * FROM tv_quote_confirmations');
        assert.equal(ledger.reserved_cost, '20');
        assert.ok(BigInt(ledger.reserved_cost) * 5n <= BigInt(ledger.baseline_cost));
        assert.equal((await db.query('SELECT * FROM tv_jobs')).rowCount, 4);
        assert.equal((await db.query('SELECT * FROM tv_dag_runs')).rowCount, 3);
        const jobId = (await db.query('SELECT job_id FROM tv_jobs LIMIT 1')).rows[0].job_id;
        const cancel = () =>
          call(write.token, 'tv_get_job', {
            jobId,
            canvasId: 'c',
            cancel: true,
            requestId: 'cancel',
            expectedRevision: batch.expectedRevision,
          });
        const cancelled = await json(await cancel());
        assert.equal(JSON.parse(cancelled.result.content[0].text).status, 'cancelled');
        assert.deepEqual(await json(await cancel()), cancelled);
        await db.query("UPDATE tv_canvases SET graph='{}' WHERE project_id='p'");
        assert.equal((await confirm()).status, 409);
        assert.equal((await run('new-run')).status, 409);
        assert.deepEqual(JSON.parse((await json(await run())).result.content[0].text), results[0]);
        assert.equal((await retake(10)).status, 409);
        t.diagnostic('8 retakes, 2 accepted, 6 denied, 20/104 reserved, replay unchanged');
      },
    );
  },
);
