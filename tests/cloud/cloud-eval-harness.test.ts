import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AmrPilotAuthClient } from '../../src/auth/amr-pilot-auth.ts';
import { createPat } from '../../src/auth/pat.ts';
import { amrPilotPatCacheKey, amrPilotPatSessionKey } from '../../src/auth/session.ts';
import { InMemoryAuthStore } from '../../src/auth/store.ts';
import type { AuthContext, PatScope } from '../../src/contracts/auth.ts';
import { CloudError } from '../../src/contracts/errors.ts';
import { amrPilotPatSession } from '../../src/entrypoints/api.ts';
import { parseConfig } from '../../src/infra/config.ts';

const identity = { actor: 'amr-eval-actor', workspace: 'amr-eval-ws' };

async function seedUserAndPat(
  scopes?: readonly PatScope[],
  role: 'owner' | 'editor' | 'viewer' = 'editor',
) {
  const store = new InMemoryAuthStore();
  if (role === 'owner') {
    const owner = await store.upsertOidcUserAndWorkspace({
      oidcSub: 'oidc-eval-owner',
      email: 'eval-owner@example.test',
      displayName: 'Eval Owner',
      externalWorkspaceId: 'ext-ws-eval-1',
    });
    const auth: AuthContext = {
      workspaceId: owner.workspace.id,
      userId: owner.user.id,
      role: 'owner',
      scopes: ['projects:read', 'projects:write', 'mcp:tools', 'workspace:admin'],
      authMode: 'oidc',
      authMethod: 'session_cookie',
    };
    const pat = await createPat(store, auth, {
      name: 'eval-owner-pat',
      ...(scopes ? { scopes } : {}),
    });
    return { store, workspaceId: owner.workspace.id, userId: owner.user.id, pat };
  }

  const member = await store.projectAmrUserAndWorkspace({
    oidcSub: `oidc-eval-${role}`,
    appUserId: `amr-user-${role}`,
    email: `eval-${role}@example.test`,
    displayName: `Eval ${role}`,
    externalWorkspaceId: 'ext-ws-eval-1',
    workspaceName: 'Eval Workspace',
    role,
  });
  const auth: AuthContext = {
    workspaceId: member.workspace.id,
    userId: member.user.id,
    role,
    scopes: role === 'viewer' ? ['projects:read', 'mcp:tools'] : ['projects:read', 'projects:write', 'mcp:tools'],
    authMode: 'oidc',
    authMethod: 'session_cookie',
  };
  const pat = await createPat(store, auth, {
    name: `eval-${role}-pat`,
    ...(scopes ? { scopes } : {}),
  });
  return { store, workspaceId: member.workspace.id, userId: member.user.id, pat };
}

test('amrPilotPatSession resolves real user AMR identity, caches it, and invalidates immediately on PAT revocation', async () => {
  const { store, workspaceId, userId, pat } = await seedUserAndPat(
    ['projects:read', 'projects:write', 'mcp:tools'],
    'editor',
  );
  const cacheMap = new Map<string, string>();
  const cache = {
    get: async (k: string) => cacheMap.get(k) ?? null,
    set: async (k: string, v: string) => {
      cacheMap.set(k, v);
    },
  };
  let resolveCalls = 0;
  const session = amrPilotPatSession(pat.id, cache, store, {
    resolveIdentity: async (oidcSub) => {
      resolveCalls += 1;
      assert.equal(oidcSub, 'oidc-eval-editor');
      return identity;
    },
  });

  assert.equal(session.key, amrPilotPatSessionKey(pat.id));
  assert.deepEqual(await session.readIdentity(), identity);
  assert.equal(resolveCalls, 1);
  assert.ok(cacheMap.has(amrPilotPatCacheKey(pat.id)));

  // Second read hits cache without calling AMR again.
  assert.deepEqual(await session.readIdentity(), identity);
  assert.equal(resolveCalls, 1);

  // Revoking the PAT immediately returns null even while cache still holds the entry.
  await store.revokePat(workspaceId, pat.id, userId);
  assert.equal(await session.readIdentity(), null);
  assert.equal(resolveCalls, 1);
});

test('amrPilotPatSession denies read-only PATs and viewer members with zero AMR calls', async () => {
  const readOnly = await seedUserAndPat(['projects:read', 'assets:read'], 'owner');
  let amrCalls = 0;
  const spyAmr = {
    resolveIdentity: async () => {
      amrCalls += 1;
      return identity;
    },
  };
  const readOnlySession = amrPilotPatSession(
    readOnly.pat.id,
    { get: async () => null },
    readOnly.store,
    spyAmr,
  );
  assert.equal(await readOnlySession.readIdentity(), null);
  assert.equal(amrCalls, 0, 'read-only PAT must make zero AMR identity/grant calls');

  const viewer = await seedUserAndPat(['projects:read', 'mcp:tools'], 'viewer');
  const viewerSession = amrPilotPatSession(
    viewer.pat.id,
    { get: async () => null },
    viewer.store,
    spyAmr,
  );
  assert.equal(await viewerSession.readIdentity(), null);
  assert.equal(amrCalls, 0, 'viewer role must make zero AMR identity/grant calls');
});

test('amrPilotPatSession maps inactive AMR 403 to null and propagates transient 503', async () => {
  const { store, pat } = await seedUserAndPat(['projects:write', 'mcp:tools'], 'editor');
  const forbiddenSession = amrPilotPatSession(pat.id, { get: async () => null }, store, {
    resolveIdentity: async () => {
      throw new CloudError('FORBIDDEN', 'Your AMR account is inactive.', { status: 403 });
    },
  });
  assert.equal(await forbiddenSession.readIdentity(), null);

  const transientClient = new AmrPilotAuthClient({
    baseUrl: 'https://amr.example.test',
    serviceToken: 'x'.repeat(40),
    fetch: async () => new Response('unavailable', { status: 503 }),
  });
  const transientSession = amrPilotPatSession(
    pat.id,
    { get: async () => null },
    store,
    transientClient,
  );
  await assert.rejects(transientSession.readIdentity(), (err: unknown) => {
    assert.ok(err instanceof CloudError);
    assert.equal(err.status, 503);
    return true;
  });
});

test('parseConfig defaults APP_PILOT_ALLOW_EVAL_SKILL_OVERRIDE to false and parses true', () => {
  const baseEnv = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/opengame',
    REDIS_URL: 'redis://127.0.0.1:6379',
    S3_ENDPOINT: 'http://127.0.0.1:9000',
    S3_ACCESS_KEY_ID: 'minioadmin',
    S3_SECRET_ACCESS_KEY: 'minioadmin',
    S3_BUCKET_PROJECTS: 'projects',
    S3_BUCKET_ASSETS: 'assets',
    S3_BUCKET_EXPORTS: 'exports',
    AUTH_MODE: 'dev',
    MODEL_GATEWAY_MODE: 'mock',
    SESSION_SECRET: 's'.repeat(40),
  };
  assert.equal(parseConfig(baseEnv).APP_PILOT_ALLOW_EVAL_SKILL_OVERRIDE, false);
  assert.equal(
    parseConfig({ ...baseEnv, APP_PILOT_ALLOW_EVAL_SKILL_OVERRIDE: 'true' })
      .APP_PILOT_ALLOW_EVAL_SKILL_OVERRIDE,
    true,
  );
});
