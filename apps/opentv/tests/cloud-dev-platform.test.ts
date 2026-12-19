import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { standaloneApiPrefix } from '../shared/api-prefix.ts';
import {
  DEV_BROWSER_COOKIE_NAME,
  DEV_SHELL_PREFIX,
  buildShellAccountSummary,
  createSyntheticAmrApp,
  defaultLocalShellState,
  handleLocalShellService,
  isAllowedLoopbackRequest,
  isolateSession,
  parseDevPlatformArgs,
} from '../scripts/dev-platform/shell-middleware.ts';

function fakeReq(init: {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  rawHeaders?: string[];
  remoteAddress?: string;
  body?: string;
}): IncomingMessage {
  const ee = new EventEmitter() as IncomingMessage;
  ee.method = init.method ?? 'GET';
  ee.url = init.url ?? '/';
  ee.headers = { ...init.headers };
  ee.headersDistinct = Object.fromEntries(
    Object.entries(ee.headers).map(([k, v]) => [k, Array.isArray(v) ? v : [String(v)]]),
  );
  ee.rawHeaders =
    init.rawHeaders ??
    Object.entries(ee.headers).flatMap(([k, v]) => [k, Array.isArray(v) ? v.join('; ') : String(v)]);
  ee.socket = { remoteAddress: init.remoteAddress ?? '127.0.0.1' } as IncomingMessage['socket'];
  if (init.body !== undefined) {
    queueMicrotask(() => {
      ee.emit('data', Buffer.from(init.body!, 'utf8'));
      ee.emit('end');
    });
  } else {
    queueMicrotask(() => ee.emit('end'));
  }
  return ee;
}

function fakeRes() {
  let status = 200;
  let headers: Record<string, string> = {};
  let body = '';
  const res = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code;
      if (hdrs) headers = { ...headers, ...hdrs };
      return res;
    },
    end(chunk?: string) {
      if (chunk) body += chunk;
      return res;
    },
  } as unknown as ServerResponse;
  return { res, result: () => ({ status, headers, body }) };
}

test('parseDevPlatformArgs handles defaults, flags, and rejects invalid ports', () => {
  assert.deepEqual(parseDevPlatformArgs([]), {
    port: 18747,
    noDocker: false,
    noSeed: false,
    help: false,
  });
  assert.deepEqual(parseDevPlatformArgs(['--port', '19000', '--no-docker', '--no-seed']), {
    port: 19000,
    noDocker: true,
    noSeed: true,
    help: false,
  });
  assert.equal(parseDevPlatformArgs(['--web-port=18888']).port, 18888);
  assert.throws(() => parseDevPlatformArgs(['--port', '80']), /Invalid port/);
  assert.throws(() => parseDevPlatformArgs(['--unknown']), /Unknown option/);
});

test('isolateSession strips foreign cookies and injects backend cookie only on exact match', () => {
  const browserCookie = `${DEV_BROWSER_COOKIE_NAME}=good-token`;
  const backendCookie = '__Host-opentv=backend-secret';

  const unmatched = fakeReq({ headers: { cookie: 'other=1; opentv_dev_session=wrong' } });
  assert.equal(isolateSession(unmatched, browserCookie, backendCookie), false);
  assert.equal(unmatched.headers.cookie, undefined);
  assert.equal(unmatched.headersDistinct.cookie, undefined);
  assert.equal(unmatched.rawHeaders.some(v => v.toLowerCase() === 'cookie'), false);

  const matched = fakeReq({ headers: { cookie: `foreign=abc; ${browserCookie}` } });
  assert.equal(isolateSession(matched, browserCookie, backendCookie), true);
  assert.equal(matched.headers.cookie, backendCookie);
  assert.deepEqual(matched.headersDistinct.cookie, [backendCookie]);
  assert.deepEqual(matched.rawHeaders, ['Cookie', backendCookie]);
});

test('isAllowedLoopbackRequest enforces exact loopback host, origin, and peer address', () => {
  const origin = new URL('http://127.0.0.1:18747');
  assert.equal(
    isAllowedLoopbackRequest(fakeReq({ headers: { host: '127.0.0.1:18747' } }), origin),
    true,
  );
  assert.equal(
    isAllowedLoopbackRequest(
      fakeReq({ headers: { host: '127.0.0.1:18747', origin: 'http://127.0.0.1:18747' } }),
      origin,
    ),
    true,
  );
  assert.equal(
    isAllowedLoopbackRequest(
      fakeReq({ headers: { host: '127.0.0.1:18747', origin: 'https://evil.example' } }),
      origin,
    ),
    false,
  );
  assert.equal(
    isAllowedLoopbackRequest(
      fakeReq({ headers: { host: '127.0.0.1:18747' }, remoteAddress: '10.0.0.5' }),
      origin,
    ),
    false,
  );
});

test('handleLocalShellService serves account summary, switches workspace, and disables telemetry', async () => {
  const state = defaultLocalShellState();
  const switched: string[] = [];

  const summaryOut = fakeRes();
  const handledSummary = await handleLocalShellService(
    fakeReq({ url: `${DEV_SHELL_PREFIX}/account/summary` }),
    summaryOut.res,
    state,
  );
  assert.equal(handledSummary, true);
  assert.equal(summaryOut.result().status, 200);
  assert.deepEqual(JSON.parse(summaryOut.result().body), buildShellAccountSummary(state));

  const switchOut = fakeRes();
  const handledSwitch = await handleLocalShellService(
    fakeReq({
      method: 'POST',
      url: `${DEV_SHELL_PREFIX}/account/workspaces/switch`,
      body: JSON.stringify({ workspaceId: 'ws-local-team' }),
    }),
    switchOut.res,
    state,
    async id => {
      switched.push(id);
    },
  );
  assert.equal(handledSwitch, true);
  assert.equal(switchOut.result().status, 200);
  assert.equal(state.activeWorkspaceId, 'ws-local-team');
  assert.deepEqual(switched, ['ws-local-team']);

  const trackingOut = fakeRes();
  await handleLocalShellService(
    fakeReq({ method: 'POST', url: `${DEV_SHELL_PREFIX}/tracking` }),
    trackingOut.res,
    state,
  );
  assert.equal(trackingOut.result().status, 204);
});

test('createSyntheticAmrApp authenticates internal token and resolves workspaces', async () => {
  const state = defaultLocalShellState();
  const amrApp = createSyntheticAmrApp({
    internalToken: 'local-secret',
    state,
    issuerOrigin: 'http://127.0.0.1:19999',
  });

  const denied = await amrApp.request(`${standaloneApiPrefix}/internal/identity/${state.authUserId}`);
  assert.equal(denied.status, 401);

  const ok = await amrApp.request(
    `${standaloneApiPrefix}/internal/identity/${state.authUserId}?workspaceId=ws-local-dev`,
    { headers: { 'x-internal-token': 'local-secret' } },
  );
  assert.equal(ok.status, 200);
  const identity = (await ok.json()) as { workspace: { workspaceId: string; role: string } };
  assert.equal(identity.workspace.workspaceId, 'ws-local-dev');
  assert.equal(identity.workspace.role, 'owner');
});
