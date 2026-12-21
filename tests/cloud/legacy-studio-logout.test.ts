import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { it } from 'node:test';
import { createBrowserSession, InMemoryAuthStore, SESSION_COOKIE_NAME } from '../../src/auth/index.ts';
import { resolveBrowserSession } from '../../src/auth/session.ts';
import { createMergedSiteTestApp, createMergedSiteTestRuntime, MERGED_ORIGIN, PUBLIC_ORIGIN } from './merged-site-harness.ts';

it('restricts legacy logout to the configured origin and matching Studio account', async t => {
  const root = await createMergedSiteTestRuntime();
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new InMemoryAuthStore();
  const host = 'gateway.example.test';
  const app = createMergedSiteTestApp(root, {
    APP_MERGED_SITE_ORIGIN: MERGED_ORIGIN, APP_MERGED_SITE_GATEWAY_HOST: host,
    APP_MERGED_SITE_PASSTHROUGH: 'true', APP_MERGED_SITE_AMR_SIGNOUT: 'true',
    OPENDESIGN_API_URL: 'https://vela-api.example.test',
  }, store);
  const html = await (await app.request('/motion', { headers: { host: new URL(PUBLIC_ORIGIN).host } })).text();
  const path = '/studio/auth/logout';
  assert.ok(html.includes(`data-merged-studio-logout="${MERGED_ORIGIN}${path}"`));
  const headers = { host, 'x-od-public-origin': MERGED_ORIGIN, origin: PUBLIC_ORIGIN };
  const preflight = await app.request(path, { method: 'OPTIONS', headers: {
    ...headers, 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-expected-app-user-id',
  } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), PUBLIC_ORIGIN);
  assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');
  const { user, workspace } = await store.projectAmrUserAndWorkspace({
    oidcSub: 'subject', appUserId: 'app-1', email: 'person@example.test', displayName: 'Person', avatarUrl: null,
    externalWorkspaceId: 'workspace', workspaceName: 'Personal', role: 'owner',
  });
  const session = await createBrowserSession(store, { userId: user.id, workspaceId: workspace.id });
  const logout = (extra: Record<string, string>) => app.request(path, {
    method: 'POST', headers: { ...headers, cookie: SESSION_COOKIE_NAME + '=' + session.token, ...extra },
  });
  const expected = { 'x-expected-app-user-id': 'app-1' };
  assert.equal((await logout({})).status, 403);
  assert.equal((await logout({ ...expected, origin: 'https://other.example.test' })).status, 403);
  const mismatch = await logout({ 'x-expected-app-user-id': 'app-2' });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.headers.has('set-cookie'), false);
  assert.ok(await resolveBrowserSession(store, session.token, { authMode: 'oidc' }));
  const response = await logout(expected);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), PUBLIC_ORIGIN);
  assert.match(response.headers.get('set-cookie') ?? '', /Path=\/studio/);
  assert.equal(await resolveBrowserSession(store, session.token, { authMode: 'oidc' }), null);
  const repeated = await logout(expected);
  assert.equal(repeated.status, 200);
  assert.deepEqual(await repeated.json(), { ok: true, status: 'no_session' });
  assert.equal(repeated.headers.has('set-cookie'), false);
});
