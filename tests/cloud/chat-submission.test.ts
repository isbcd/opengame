import { buildProjectApiPath, STUDIO_API_PREFIX } from '../../studio/src/utils/projectRouting.ts';
import { rm } from 'node:fs/promises';
import { apiUrl, CLOUD_API_PREFIX, LEGACY_API_PREFIX } from '../../shared/api-paths.ts';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Hono } from 'hono';
import {
  createAuthMiddleware, createBrowserSession, createMcpBearerAuthMiddleware, createPat,
  InMemoryAuthStore, SESSION_COOKIE_NAME, type AuthEnv,
} from '../../src/auth/index.ts';
import { resolveBrowserSession } from '../../src/auth/session.ts';
import { installMergedSite } from '../../src/entrypoints/merged-site-middleware.ts';
import { parseConfig } from '../../src/infra/config.ts';
import { MERGED_SITE_ORIGIN_HEADER } from '../../src/infra/merged-site.ts';
import { createMergedSiteTestApp, createMergedSiteTestRuntime, MERGED_ORIGIN, MERGED_SITE_BASE_ENV, PUBLIC_ORIGIN } from './merged-site-harness.ts';

async function fixture(mode: 'single' | 'split' | 'legacy') {
  const merged = mode !== 'legacy';
  const env = {
    ...MERGED_SITE_BASE_ENV, PAT_AUTH_ENABLED: 'true', APP_MERGED_SITE_GATEWAY_HOST: 'gateway.example.test',
    APP_MERGED_SITE_ORIGIN: merged ? MERGED_ORIGIN : undefined,
    APP_MERGED_SITE_PASSTHROUGH: String(mode === 'single'),
  };
  const config = parseConfig(env);
  const store = new InMemoryAuthStore();
  const member = (id: string, workspace: string) => store.projectAmrUserAndWorkspace({
    oidcSub: id, appUserId: 'external-' + id, email: id + '@example.test', displayName: id,
    avatarUrl: null, externalWorkspaceId: workspace, workspaceName: workspace, role: 'owner',
  });
  const a = await member('alice', 'shared');
  const b = await member('bob', 'shared');
  const other = await member('alice', 'second');
  assert.equal(a.workspace.id, b.workspace.id);
  assert.equal(a.user.id, other.user.id);
  const session = (account: typeof a) => createBrowserSession(store, {
    userId: account.user.id, workspaceId: account.workspace.id,
  });
  const app = new Hono<AuthEnv>();
  installMergedSite(app, config);
  const calls: string[] = [];
  app.post('/mcp', createMcpBearerAuthMiddleware({ config, store }), c => c.json({ ok: true }));
  app.use('*', createAuthMiddleware({ config, store }));
  app.post('*', c => {
    calls.push('create task', 'charge');
    return c.json({ user: c.get('auth').userId });
  });
  const post = async (account: typeof a, path: string, headers: Record<string, string> = {}, router: Pick<typeof app, 'request'> = app) => {
    const { token } = await session(account);
    return router.request(mode === 'single' ? '/studio' + path : path, { method: 'POST', body: '{}', headers: {
      host: mode === 'single' ? 'gateway.example.test' : new URL(PUBLIC_ORIGIN).host,
      cookie: SESSION_COOKIE_NAME + '=' + token, 'content-type': 'application/json',
      origin: merged ? MERGED_ORIGIN : PUBLIC_ORIGIN, ...(merged ? { [MERGED_SITE_ORIGIN_HEADER]: MERGED_ORIGIN } : {}),
      ...headers,
    } });
  };
  return { a, b, other, post, calls, store, session, app, env };
}

for (const mode of ['single', 'split', 'legacy'] as const) {
  it(mode + ' checks render and archive aliases before a shared project can enqueue work', async t => {
    const { a, b, other, post, calls, store, env } = await fixture(mode);
    const root = await createMergedSiteTestRuntime();
    t.after(() => rm(root, { recursive: true, force: true }));
    const api = createMergedSiteTestApp(root, { ...env, APP_DATA_DIR: root }, store);
    const owner = { 'x-studio-draft-state': 'owned', 'x-studio-draft-user-id': a.user.id, 'x-studio-draft-workspace-id': a.workspace.id };
    const paths = [buildProjectApiPath('shared', '/render'), STUDIO_API_PREFIX + '/exports/job/archive',
      ...['/projects/shared/render', '/projects/shared/exports', '/exports/job/archive', '/render/job/archive']
        .map(path => LEGACY_API_PREFIX + path)];
    const clients: Record<string, string>[] = [owner, {}, { 'x-studio-draft-state': 'user-only', 'x-studio-draft-user-id': a.user.id }];
    // The auth middleware also guards unknown URLs. Verify each alias is actually registered.
    const routes = api.routes.filter(route => route.method === 'POST').map(route =>
      route.path.replace(/:projectId|:id/g, 'shared').replace(':jobId', 'job'));
    for (const path of paths) {
      assert.ok(routes.includes(path), path);
      for (const current of [b, other]) {
        const actual = await post(current, path, owner, api);
        assert.equal(actual.status, 409, path);
        const denial = await actual.json();
        assert.equal(denial.code, current === b ? 'DRAFT_OWNER_MISMATCH' : 'DRAFT_WORKSPACE_MISMATCH');
        assert.deepEqual(denial.current, { user: current.user.id, workspace: current.workspace.id, label: current.user.email });
        assert.equal((await post(current, path, owner)).status, 409);
      }
      assert.deepEqual(calls.splice(0), []);
      for (const headers of clients) {
        assert.equal((await post(a, path, headers)).status, 200);
        assert.deepEqual(calls.splice(0), ['create task', 'charge']);
      }
    }
  });
  it(mode + ' rejects stale Studio writes before task creation or billing, including in a shared workspace', async t => {
    const { a, b, other, post, calls, store, env } = await fixture(mode);
    const root = await createMergedSiteTestRuntime();
    t.after(() => rm(root, { recursive: true, force: true }));
    const api = createMergedSiteTestApp(root, { ...env, APP_DATA_DIR: root }, store);
    const owner = { 'x-studio-draft-user-id': a.user.id, 'x-studio-draft-workspace-id': a.workspace.id };
    for (const path of [apiUrl('super-agent/chats'), apiUrl('super-agent/chats/id/turn'),
      apiUrl('super-agent/chats/id/queue'), apiUrl('super-agent/chats/id/queue/item'),
      ...[CLOUD_API_PREFIX, LEGACY_API_PREFIX].flatMap(prefix =>
        ['/games', '/games/template/remix', '/games/copy/trailer'].map(path => prefix + path))]) {
      for (const current of [b, other]) {
        const actual = await post(current, path, owner, api);
        assert.equal(actual.status, 409, path + ' ' + actual.status);
        assert.equal((await actual.json()).code, current === b ? 'DRAFT_OWNER_MISMATCH' : 'DRAFT_WORKSPACE_MISMATCH');
        const response = await post(current, path, owner);
        assert.equal(response.status, 409, path);
        const denial = await response.json();
        assert.equal(denial.code, current === b ? 'DRAFT_OWNER_MISMATCH' : 'DRAFT_WORKSPACE_MISMATCH');
        assert.deepEqual(denial.current, { user: current.user.id, workspace: current.workspace.id, label: current.user.email });
      }
    }
    assert.equal((await post(other, apiUrl('super-agent/chats'), { ...owner, 'x-openmotion-workspace-id': a.workspace.id })).status, 409);
    assert.equal((await post(a, apiUrl('super-agent/chats'), { 'x-studio-draft-user-id': a.user.id })).status, 409);
    assert.deepEqual(calls, []);
    assert.equal((await post(a, apiUrl('super-agent/chats'), owner)).status, 200);
    assert.deepEqual(calls, ['create task', 'charge']);
  });
  it(mode + ' compares the known user for a host without a workspace', async () => {
    const { a, b, post, calls } = await fixture(mode);
    const path = apiUrl('super-agent/chats');
    const owner = { 'x-studio-draft-state': 'user-only', 'x-studio-draft-user-id': a.user.id };
    assert.equal((await post(b, path, owner)).status, 409);
    assert.equal((await post(a, path, { ...owner, 'x-openmotion-workspace-id': 'other' })).status, 409);
    assert.deepEqual(calls, []);
    assert.equal((await post(a, path, owner)).status, 200);
    assert.deepEqual(calls, ['create task', 'charge']);
  });
  it(mode + ' keeps untagged writes from older Studio pages working', async () => {
    const { a, post } = await fixture(mode);
    assert.equal((await post(a, apiUrl('super-agent/chats'))).status, 200);
  });
}

for (const client of ['external MCP', 'Agent']) {
  it('preserves untagged bearer requests from ' + client, async () => {
    const { app, a, session, store } = await fixture('legacy');
    const { token } = await session(a);
    const resolved = await resolveBrowserSession(store, token, { authMode: 'oidc' });
    const pat = await createPat(store, resolved!.auth, { name: client });
    const response = await app.request(client === 'Agent' ? apiUrl('super-agent/chats') : '/mcp', {
      method: 'POST', headers: { authorization: 'Bearer ' + pat.token },
    });
    assert.equal(response.status, 200);
  });
}
