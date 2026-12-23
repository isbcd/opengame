import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Hono } from 'hono';
import {
  createAuthMiddleware, createAuthRoutes, createBrowserSession, InMemoryAuthCache,
  InMemoryAuthStore, SESSION_COOKIE_NAME, type AuthEnv,
} from '../../src/auth/index.ts';
import { sessionCacheKey } from '../../src/auth/session.ts';
import { createAccountRoutes } from '../../src/routes/account.ts';
import { MockModelGateway } from '../../src/services/mock-model-adapter.ts';
import { makeGatewayConfig } from './gateway-config.fixture.ts';

async function fixture() {
  const config = makeGatewayConfig();
  const store = new InMemoryAuthStore();
  const cache = new InMemoryAuthCache();
  const profile = { oidcSub: 'subject', appUserId: 'actor', displayName: 'User', role: 'owner' as const };
  const { user, workspace: personal } = await store.projectAmrUserAndWorkspace({
    ...profile, externalWorkspaceId: 'personal', workspaceName: 'Personal', workspaceType: 'personal',
  });
  const { workspace: team } = await store.projectAmrUserAndWorkspace({
    ...profile, externalWorkspaceId: 'team', workspaceName: 'Team', workspaceType: 'team',
  });
  const session = await createBrowserSession(store, { userId: user.id, workspaceId: personal.id });
  const app = new Hono<AuthEnv>();
  app.route('/', createAuthRoutes({ config, store, cache }));
  app.use('/account/*', createAuthMiddleware({ config, store, cache }));
  app.route('/account', createAccountRoutes({ config, authStore: store, cache, gateway: new MockModelGateway() }));
  const headers = { Cookie: SESSION_COOKIE_NAME + '=' + session.token, Origin: config.APP_PUBLIC_ORIGIN };
  const select = (workspaceId: string) => app.request('/account/workspaces/switch', {
    method: 'POST', headers, body: JSON.stringify({ workspaceId }),
  });
  const me = async () => {
    const response = await app.request('/auth/me', { headers });
    assert.equal(response.status, 200);
    return (await response.json()).activeWorkspaceId;
  };
  const current = () => store.findActiveSessionByTokenHash(session.tokenHash);
  return { store, cache, session, personal, team, select, me, current };
}

function pauseOnce() {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let first = true;
  return {
    entered: entered.promise,
    resume: resume.resolve,
    async pause() {
      if (!first) return;
      first = false;
      entered.resolve();
      await resume.promise;
    },
  };
}

for (const stage of ['first session read', 'workspace write']) {
  it('rejects a late ' + stage + ' after switching to a team and back', async () => {
    const { store, team, personal, select, me, current } = await fixture();
    const barrier = pauseOnce();
    if (stage === 'first session read') {
      const read = store.findActiveSessionByTokenHash.bind(store);
      store.findActiveSessionByTokenHash = async hash => {
        const row = await read(hash);
        const snapshot = row && { ...row };
        await barrier.pause();
        return snapshot;
      };
    } else {
      const update = store.updateSessionWorkspace.bind(store);
      store.updateSessionWorkspace = async (...args) => {
        await barrier.pause();
        return update(...args);
      };
    }
    const late = select(team.id);
    await barrier.entered;
    assert.equal((await select(team.id)).status, 200);
    assert.equal((await select(personal.id)).status, 200);
    barrier.resume();
    const result = await late;
    assert.deepEqual([result.status, (await current())?.workspaceId, await me()], [409, personal.id, personal.id]);
  });
}

it('ignores a team cache fill that completes after switching back to personal', async () => {
  const { cache, session, team, personal, select, me, current } = await fixture();
  assert.equal((await select(team.id)).status, 200);
  const barrier = pauseOnce();
  const set = cache.set.bind(cache);
  cache.set = async (key, value, ttl) => {
    if (key === sessionCacheKey(session.tokenHash)) await barrier.pause();
    await set(key, value, ttl);
  };
  const late = me();
  await barrier.entered;
  assert.equal((await select(personal.id)).status, 200);
  barrier.resume();
  await late;
  assert.equal((await current())?.workspaceId, personal.id);
  assert.equal(await me(), personal.id);
});

it('does not report a successful switch for a session revoked before the update', async () => {
  const { store, session, team, select } = await fixture();
  const update = store.updateSessionWorkspace.bind(store);
  store.updateSessionWorkspace = async (...args) => {
    await store.revokeSessionById(session.sessionId);
    return update(...args);
  };
  const response = await select(team.id);
  assert.equal(response.status, 401);
  assert.equal((await response.json()).ok, false);
});
