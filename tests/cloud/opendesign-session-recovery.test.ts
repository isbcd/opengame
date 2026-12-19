import assert from 'node:assert/strict';
import { it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createDbHandle } from '../../src/db/client.ts';
import { createPgAuthStore } from '../../src/auth/store.ts';
import { createPat } from '../../src/auth/pat.ts';
import { createOpenDesignCloudMount } from '../../src/services/opendesign-cloud-mount.ts';
import { Hono } from 'hono';
import {
  AmrIdentityClient, InMemoryAuthCache, InMemoryAuthStore, createAuthMiddleware,
  createBrowserSession, type AuthEnv,
} from '../../src/auth/index.ts';
import { parseConfig } from '../../src/infra/config.ts';

function oidcConfig(overrides: Record<string, string> = {}) {
  return parseConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://test:test@127.0.0.1:5432/test',
    REDIS_URL: 'redis://127.0.0.1:6379',
    APP_PUBLIC_ORIGIN: 'https://motion.example.test',
    AUTH_MODE: 'oidc',
    SESSION_SECRET: '0'.repeat(32),
    OIDC_ISSUER: 'https://amr-api.example.test/api/auth',
    OIDC_CLIENT_ID: 'openmotion-cloud',
    OIDC_CLIENT_SECRET: 'ephemeral-test-client-secret',
    OPENDESIGN_API_URL: 'https://amr-api.example.test',
    OPENDESIGN_INTERNAL_API_TOKEN: 'ephemeral-internal-token',
    OAUTH_DCR_RATE_LIMIT_PER_MIN: '3',
    MODEL_GATEWAY_MODE: 'mock',
    ...overrides,
  });
}

async function setup() {
  const store = new InMemoryAuthStore();
  const cache = new InMemoryAuthCache();
  const project = (id: string, type: 'team' | 'personal') => store.projectAmrUserAndWorkspace({
    oidcSub: 'subject', appUserId: 'app', displayName: 'Tester',
    workspaceName: id, externalWorkspaceId: id, role: 'owner', workspaceType: type,
  });
  const personal = await project('home', 'personal');
  const team = await project('removed', 'team');
  const other = await project('other', 'team');
  const session = await createBrowserSession(store, { userId: team.user.id, workspaceId: team.workspace.id });
  const state = { removed: true, lifecycleState: 'active', appUserId: 'app', unavailable: false, race: false };
  const amrIdentity = new AmrIdentityClient({
    apiUrl: 'https://identity.example.test', internalToken: 'fixture', cache, cacheTtlSec: 60,
    fetcher: async url => {
      const target = new URL(String(url)).searchParams.get('workspaceId');
      if (state.unavailable) return Response.json({}, { status: 503 });
      if (state.removed && target === 'removed') return Response.json({ error: 'workspace_not_found' }, { status: 404 });
      if (state.race) await store.updateSessionWorkspace(session.sessionId, other.workspace.id);
      return Response.json({
        active: true, status: 'active', authUserId: 'subject', appUserId: state.appUserId,
        workspace: { workspaceId: target, workspaceName: target, workspaceType: target === 'home' ? 'personal' : 'team',
          workspaceMemberId: 'member', role: 'owner', lifecycleState: state.lifecycleState, effectiveWriteAccess: 'writable' },
        workspaces: [{ workspaceId: 'home' }, { workspaceId: 'other' }],
      });
    },
  });
  const app = new Hono<AuthEnv>();
  app.use('*', createAuthMiddleware({ config: oidcConfig(), store, cache, amrIdentity }));
  app.all('*', c => c.json({ id: c.get('auth').externalWorkspaceId, directory: [...(c.get('designWorkspaceIds') ?? [])] }));
  const read = (path = '/api/design/session', headers: Record<string, string> = {}) =>
    app.request(path, { headers: { cookie: 'om_session=' + session.token, ...headers } });
  const selected = async () => (await store.findActiveSessionByTokenHash(session.tokenHash))?.workspaceId;
  return { read, selected, state, team, personal, other, session, store };
}

it('refreshes stale AMR membership, repairs the session and drops the cached team', async () => {
  const f = await setup();
  f.state.removed = false;
  assert.equal((await f.read()).status, 200);
  f.state.removed = true;
  assert.deepEqual(await (await f.read()).json(), { id: 'home', directory: ['home', 'other'] });
  assert.equal(await f.selected(), f.personal.workspace.id);
  assert.equal((await (await f.read('/auth/me')).json()).id, 'home');
});

it('recovers when the local team membership has already disappeared', async () => {
  const f = await setup();
  f.store.memberships.delete(f.team.workspace.id + ':' + f.team.user.id);
  assert.equal((await f.read()).status, 200);
  assert.equal(await f.selected(), f.personal.workspace.id);
});

it('never repairs explicit scopes, ordinary project requests or unrelated login routes', async () => {
  for (const name of ['x-od-workspace-id', 'x-od-workspace-member-id', 'x-workspace-id']) {
    const f = await setup();
    assert.equal((await f.read(undefined, { [name]: 'removed' })).status, 404);
    assert.equal(await f.selected(), f.team.workspace.id);
  }
  for (const path of ['/api/design/session?workspaceId=removed', '/api/design/projects/p', '/auth/me']) {
    const f = await setup();
    assert.equal((await f.read(path)).status, 404);
    assert.equal(await f.selected(), f.team.workspace.id);
  }
});

it('fails closed on upstream errors, account mismatch, or a locked personal workspace', async () => {
  for (const patch of [{ unavailable: true }, { appUserId: 'different' }, { lifecycleState: 'locked' }]) {
    const f = await setup();
    Object.assign(f.state, patch);
    assert.ok((await f.read()).status >= 400);
    assert.equal(await f.selected(), f.team.workspace.id);
  }
});

it('does not overwrite another tab or revive a signed-out session', async () => {
  const f = await setup();
  f.state.race = true;
  assert.equal((await f.read()).status, 403);
  assert.equal(await f.selected(), f.other.workspace.id);
  await f.store.revokeSessionById(f.session.sessionId);
  assert.equal((await f.read()).status, 401);
});

it('accepts two tabs repairing the same session to the same personal workspace', { timeout: 5000 }, async () => {
  const f = await setup();
  const update = f.store.updateSessionWorkspace.bind(f.store);
  const both = Promise.withResolvers<void>();
  let arrivals = 0;
  f.store.updateSessionWorkspace = async (...args) => {
    if (++arrivals === 2) both.resolve();
    await both.promise;
    return update(...args);
  };
  const responses = await Promise.all([f.read(), f.read()]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal((await response.json()).id, 'home');
  }
  assert.equal(await f.selected(), f.personal.workspace.id);
});

it('rejects a session revoked between verification and the guarded repair', async () => {
  const f = await setup();
  f.store.updateSessionWorkspace = async id => {
    await f.store.revokeSessionById(id);
    return false;
  };
  assert.equal((await f.read()).status, 403);
  assert.equal(await f.selected(), undefined);
});

it('filters stale local team memberships on the Design mount for personal bearer requests', async t => {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) return t.skip('requires PostgreSQL');
  const handle = createDbHandle({ connectionString: databaseUrl });
  const db = handle.db;
  const store = createPgAuthStore(db);
  const subject = randomUUID();
  const home = randomUUID();
  const team = randomUUID();
  const project = (id: string, workspaceType: 'personal' | 'team') => store.projectAmrUserAndWorkspace({
    oidcSub: subject, appUserId: subject, displayName: 'Fixture', externalWorkspaceId: id,
    workspaceName: id, role: 'owner', workspaceType,
  });
  try {
    const personal = await project(home, 'personal');
    await project(team, 'team');
    const pat = await createPat(store, {
      workspaceId: personal.workspace.id, userId: personal.user.id, role: 'owner',
      scopes: ['projects:read'], authMode: 'oidc', authMethod: 'session_cookie',
    }, { name: 'session fixture', scopes: ['projects:read'] });
    const config = oidcConfig({ PAT_AUTH_ENABLED: 'true' });
    const amrIdentity = new AmrIdentityClient({
      apiUrl: 'https://identity.example.test', internalToken: 'fixture',
      fetcher: async () => Response.json({
        active: true, status: 'active', authUserId: subject, appUserId: subject,
        workspace: { workspaceId: home, workspaceName: home, workspaceType: 'personal',
          workspaceMemberId: personal.user.id, role: 'owner', lifecycleState: 'active', effectiveWriteAccess: 'writable' },
        workspaces: [{ workspaceId: home }],
      }),
    });
    const mount = createOpenDesignCloudMount({
      db, config, authMiddleware: createAuthMiddleware({ config, store, amrIdentity }), previewTokenSecret: 'z'.repeat(48),
    });
    const app = new Hono().route('/api/design', mount.apiRouter);
    const headers = { authorization: 'Bearer ' + pat.token, 'content-type': 'application/json' };
    const session = await app.request('/api/design/session', { headers });
    assert.equal(session.status, 200);
    const payload = await session.json();
    assert.equal(payload.authenticated, true);
    assert.deepEqual(payload.workspaces.map((w: { workspaceId: string }) => w.workspaceId), [home]);
    const denied = await app.request('/api/design/workspaces/select', {
      method: 'POST', headers, body: JSON.stringify({ workspaceId: team }),
    });
    assert.equal(denied.status, 403);
    const projects = (workspaceId: string) => app.request('/api/design/workspaces/' + workspaceId + '/projects', {
      headers: { ...headers, 'x-od-workspace-id': workspaceId },
    });
    assert.equal((await projects(home)).status, 200);
    assert.equal((await projects(team)).status, 403);
  } finally {
    await db.$client.query('DELETE FROM public.workspaces WHERE external_workspace_id IN ($1, $2)', [home, team]);
    await db.$client.query('DELETE FROM public.users WHERE oidc_sub = $1', [subject]);
    await handle.close();
  }
});
