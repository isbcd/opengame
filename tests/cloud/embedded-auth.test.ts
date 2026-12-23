import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import { installMergedSite } from '../../src/entrypoints/merged-site-middleware.ts';
import { MERGED_SITE_ORIGIN_HEADER } from '../../src/infra/merged-site.ts';
import { AmrEmbeddedAuthClient, createEmbeddedAuthRoutes, embeddedAuthConfigured } from '../../src/auth/embedded-auth.ts';
import { InMemoryAuthCache, InMemoryAuthStore, sha256Hex } from '../../src/auth/store.ts';
import { parseConfig } from '../../src/infra/config.ts';
import { amrPilotSessionCacheKey, oneTapSessionProofCacheKey, resolveBrowserSession } from '../../src/auth/session.ts';
import { createAuthRoutes } from '../../src/auth/routes.ts';
import { AmrIdentityClient, SESSION_COOKIE_NAME, oneTapChallengeCookieName } from '../../src/auth/index.ts';
import { AmrPilotAuthClient } from '../../src/auth/amr-pilot-auth.ts';
import type { OidcService } from '../../src/auth/oidc.ts';

const origin = 'https://app.example.test';
const email = 'fixture@example.test';
const identity = { authUserId: 'auth-fixture', appUserId: 'app-fixture', email, name: 'Fixture', image: null, isNewUser: false };
const result = { ok: true, ...identity };

function config(overrides: Record<string, string | undefined> = {}) {
  return parseConfig({
    NODE_ENV: 'test', AUTH_MODE: 'oidc', APP_PUBLIC_ORIGIN: origin,
    OIDC_ISSUER: 'https://idp.example.test', OIDC_CLIENT_ID: 'fixture', SESSION_SECRET: 's'.repeat(32),
    PREVIEW_PUBLIC_ORIGIN: 'https://preview.example.test', STUDIO_CSP_ENFORCE: 'true',
    AMR_EMBEDDED_AUTH_ENABLED: 'true', AMR_EMBEDDED_AUTH_ORIGIN: 'https://idp.example.test', AMR_API_INTERNAL_URL: 'https://service.example.test',
    AMR_EMBEDDED_AUTH_CLIENT_ID: 'fixture-client', AMR_EMBEDDED_AUTH_CLIENT_SECRET: 'x'.repeat(32),
    OPENGAME_INTERNAL_API_TOKEN: 'p'.repeat(32), OPENDESIGN_INTERNAL_API_TOKEN: 'i'.repeat(32),
    MODEL_GATEWAY_MODE: 'mock', DATABASE_URL: 'postgres://localhost/fixture', REDIS_URL: 'redis://localhost:6379',
    ...overrides,
  });
}

function fixture(handler: (action: string, body: Record<string, unknown>) => Response | Promise<Response>,
  turnstile: { enabled: boolean; siteKey?: string } = { enabled: false },
  saveSessionProof?: (tokenHash: string, proof: string, expiresAt: string | undefined) => Promise<void>) {
  const store = new InMemoryAuthStore();
  const cache = new InMemoryAuthCache();
  const settings = config({ OPENDESIGN_CONSOLE_URL: 'https://accounts.example.test/cloud/?unused=value#section' });
  const requests: Record<string, unknown>[] = [];
  const client = new AmrEmbeddedAuthClient(settings, async (input, init) => {
    assert.equal(new URL(String(input)).origin, 'https://idp.example.test');
    const action = new URL(String(input)).pathname.split('/').at(-1)!;
    assert.equal(new URL(String(input)).pathname, `/api/internal/auth/embedded/v1/${action}`);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('cookie'), null);
    assert.equal(headers.get('origin'), null);
    assert.equal(headers.get('authorization'), null);
    assert.equal(headers.get('x-embedded-client-id'), settings.AMR_EMBEDDED_AUTH_CLIENT_ID);
    assert.equal(headers.get('x-embedded-client-secret'), settings.AMR_EMBEDDED_AUTH_CLIENT_SECRET);
    assert.equal(init?.redirect, 'error');
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    assert.equal(body.expectedOrigin, origin);
    assert.equal(body.remoteIp, '192.0.2.1');
    assert.match(String(body.browserBindingHash), /^[a-f0-9]{64}$/);
    // Keep only non-sensitive assertion fields from the local fixture.
    requests.push({ action, flowId: body.flowId, attemptId: body.attemptId, email: body.email });
    if (action === 'providers') return Response.json({ providers: ['email', 'google', 'github'], turnstile });
    return handler(action, body);
  });
  const app = createEmbeddedAuthRoutes({
    config: settings, cache, store, client,
    identity: { resolveAndProjectLogin: async () => ({
      membership: await store.projectAmrUserAndWorkspace({
        oidcSub: identity.authUserId, appUserId: identity.appUserId, email, displayName: identity.name,
        externalWorkspaceId: 'workspace-fixture', workspaceName: 'Fixture', workspaceType: 'personal', role: 'owner',
      }),
      identity,
    }) as never },
    pilot: { resolveIdentity: async () => ({ actor: 'actor-fixture', workspace: 'workspace-fixture' }) },
    cancelSilent: async () => {}, rotateIntent: () => {}, nextEpoch: () => 1, loggedOut: async () => false,
    ...(saveSessionProof ? { saveSessionProof } : {}),
  });
  let cookie = '';
  let attemptId = '';
  const post = (action: string, body: object = {}, options?: { origin?: string; attemptId?: string }) =>
    app.request(`${origin}/${action}`, {
      method: 'POST', body: JSON.stringify(body), headers: {
        'content-type': 'application/json', origin: options?.origin ?? origin, 'sec-fetch-site': 'same-origin',
        'x-forwarded-for': '192.0.2.1', cookie, 'x-embedded-attempt': options?.attemptId ?? attemptId,
      },
    });
  const begin = async () => {
    const response = await post('begin');
    assert.equal(response.status, 200);
    const data = await response.json();
    const attemptCookie = response.headers.getSetCookie()[0];
    if (data.embeddedEmailEnabled) {
      assert.ok(attemptCookie);
      cookie = attemptCookie.split(';')[0]!;
      assert.match(attemptCookie, /HttpOnly/);
      assert.match(attemptCookie, /Secure/);
    } else {
      assert.equal(attemptCookie, undefined);
    }
    attemptId = data.attemptId;
    return data;
  };
  const assertSession = async (response: Response) => {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { authenticated: true });
    const token = response.headers.getSetCookie().find(value => value.startsWith('om_session='))?.split(';')[0]?.slice('om_session='.length);
    assert.ok(token);
    const session = await resolveBrowserSession(store, token, { authMode: 'oidc', cache });
    assert.equal(session?.auth.appUserId, identity.appUserId);
    assert.deepEqual(JSON.parse((await cache.get(amrPilotSessionCacheKey(sha256Hex(token))))!), { actor: 'actor-fixture', workspace: 'workspace-fixture' });
    return token;
  };
  return { begin, post, requests, store, cache, assertSession };
}

describe('First-party embedded authentication BFF', () => {
  it('is disabled by default and refuses enrollment without enforceable isolation', () => {
    assert.equal(embeddedAuthConfigured(config()), true);
    assert.equal(embeddedAuthConfigured(config({ AMR_EMBEDDED_AUTH_ENABLED: 'false' })), false);
    assert.throws(() => config({ STUDIO_CSP_ENFORCE: 'false' }), /AMR_EMBEDDED_AUTH_ENABLED requires/);
    assert.throws(() => config({
      STUDIO_CSP_ENFORCE: 'false', STUDIO_CSP_ENFORCE_ORIGIN: 'https://site.example.test',
      APP_MERGED_SITE_ORIGIN: 'https://site.example.test', APP_MERGED_SITE_PASSTHROUGH: 'true',
      APP_MERGED_SITE_GATEWAY_HOST: 'gateway.example.test',
    }), /AMR_EMBEDDED_AUTH_ENABLED requires/);
  });

  it('advertises only the configured hosted recovery path before the user enters an email', async () => {
    const f = fixture(() => { throw new Error('No email request expected'); });
    assert.equal((await f.begin()).forgotPasswordUrl, 'https://accounts.example.test/cloud/forgot-password');
    assert.deepEqual(f.requests.map(request => request.action), ['providers']);
  });

  it('enables native email with a required site key and forwards fresh challenge tokens only to AMR', async () => {
    const f = fixture((action, body) => {
      if (action === 'start') {
        if (!body.turnstileToken) return Response.json({ code: 'TURNSTILE_REQUIRED' }, { status: 400 });
        assert.equal(body.turnstileToken, 'fixture-start');
        return Response.json({ kind: 'password' });
      }
      if (body.turnstileToken === 'fixture-rejected') return Response.json({ code: 'TURNSTILE_FAILED' }, { status: 403 });
      assert.equal(body.turnstileToken, 'fixture-password-check');
      return Response.json(result);
    }, { enabled: true, siteKey: 'fixture-site' });
    assert.deepEqual((await f.begin()).turnstile, { enabled: true, siteKey: 'fixture-site' });
    const missing = await f.post('start', { email });
    assert.equal(missing.status, 400);
    assert.equal((await missing.json()).code, 'TURNSTILE_REQUIRED');
    const overlong = await f.post('start', { email, turnstileToken: 'x'.repeat(2049) });
    assert.equal(overlong.status, 400);
    assert.deepEqual(await (await f.post('start', { email, turnstileToken: 'fixture-start' })).json(), { kind: 'password' });
    const rejected = await f.post('password', { password: 'fixture-password', turnstileToken: 'fixture-rejected' });
    assert.equal(rejected.status, 403);
    assert.equal((await rejected.json()).code, 'TURNSTILE_FAILED');
    assert.equal(f.store.sessions.size, 0);
    await f.assertSession(await f.post('password', { password: 'fixture-password', turnstileToken: 'fixture-password-check' }));
  });

  it('forwards a new resend token with only server-owned flow and email state', async () => {
    const f = fixture((action, body) => {
      assert.equal(action, 'start');
      assert.equal(body.email, email);
      if (body.flowId) {
        assert.equal(body.flowId, 'internal-flow');
        assert.equal(body.turnstileToken, 'fixture-resend');
        return Response.json({ code: 'TURNSTILE_UNAVAILABLE' }, { status: 503 });
      }
      assert.equal(body.turnstileToken, 'fixture-start');
      return Response.json({ kind: 'register', stage: 'verify', email, needsName: true, flowId: 'internal-flow' });
    }, { enabled: true, siteKey: 'fixture-site' });
    await f.begin();
    assert.equal((await f.post('start', { email, turnstileToken: 'fixture-start' })).status, 200);
    const error = await f.post('resend', { turnstileToken: 'fixture-resend' });
    assert.equal(error.status, 503);
    assert.equal((await error.json()).code, 'TURNSTILE_UNAVAILABLE');
    assert.equal(f.store.sessions.size, 0);
    assert.equal((await f.post('resend', { turnstileToken: 'fixture-next' })).status, 409);
  });

  it('retains hosted recovery without issuing an attempt when a required site key is missing', async () => {
    for (const siteKey of [undefined, '', '   ']) {
      const f = fixture(() => { throw new Error('No native request expected'); }, { enabled: true, siteKey });
      assert.equal((await f.begin()).embeddedEmailEnabled, false);
      assert.equal((await f.post('start', { email })).status, 409);
    }
  });

  it('logs in a password account, retains rate-limit UX, rejects browser-supplied AMR state and never returns upstream credentials', async () => {
    let attempts = 0;
    const f = fixture((action) => {
      if (action === 'start') return Response.json({ kind: 'password' });
      if (++attempts === 1) return Response.json({ code: 'INVALID_EMAIL_OR_PASSWORD' }, { status: 401 });
      if (attempts === 2) return Response.json({ code: 'RATE_LIMITED', retryAfterSeconds: 10 }, { status: 429 });
      return Response.json({ ...result, unexpectedPrivateField: 'fixture-secret' });
    });
    await f.begin();
    assert.equal((await f.post('start', { email }, { origin: 'https://other.example.test' })).status, 403);
    assert.equal((await f.post('start', { email, flowId: 'caller-input' })).status, 400);
    assert.equal((await f.post('start', { email }, { attemptId: 'different-attempt' })).status, 409);
    assert.deepEqual(await (await f.post('start', { email })).json(), { kind: 'password' });
    assert.equal((await f.post('password', { password: 'fixture-password' })).status, 401);
    const limited = await f.post('password', { password: 'fixture-password' });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '10');
    await f.assertSession(await f.post('password', { password: 'fixture-password' }));
    assert.equal((await f.post('password', { password: 'fixture-password' })).status, 409);
  });

  const billingIdentity = (tickets: string[]) => ({
    isOneTapConfigured: () => true,
    verifyAndEnrichAuthContext: async (_store: unknown, auth: object) => ({ ...auth, authUserId: identity.authUserId, appUserId: identity.appUserId }),
    createOneTapHandoffTicket: async (input: { sessionProof: string }) => {
      tickets.push(input.sessionProof);
      return { handoffUrl: 'https://accounts.example.test/handoff?ticket=1' };
    },
  }) as unknown as AmrIdentityClient;

  it('recovers billing without a dead end after an embedded email sign-in that returned no session proof', async () => {
    const f = fixture(action => action === 'start' ? Response.json({ kind: 'password' }) : Response.json(result));
    await f.begin();
    await f.post('start', { email });
    const token = await f.assertSession(await f.post('password', { password: 'fixture-password' }));
    assert.equal(await f.cache.get(oneTapSessionProofCacheKey(sha256Hex(token))), null);

    const tickets: string[] = [];
    const app = createAuthRoutes({
      config: config({ OPENDESIGN_CONSOLE_URL: 'https://accounts.example.test' }), store: f.store, cache: f.cache,
      amrIdentity: billingIdentity(tickets), oidc: {} as OidcService,
    });
    const url = `${origin}/auth/upgrade-handoff?targetPath=%2Fdashboard&billing=plan&requireAuth=1&expectedExternalWorkspaceId=workspace-fixture`;
    const headers = { cookie: `om_session=${token}` };
    const api = await app.request(url, { headers });
    assert.equal(api.status, 401);
    const body = await api.json();
    assert.equal(body.code, 'REAUTH_REQUIRED');
    assert.match(body.error, /fresh sign-in before opening billing/);
    assert.match(body.loginUrl, /^\/auth\/login\?prompt=login&returnTo=/);

    // The browser first asks the identity provider without interaction.
    const browser = await app.request(url, { headers: { ...headers, accept: 'text/html' } });
    assert.equal(browser.status, 302);
    const silent = new URL(browser.headers.get('location')!, origin);
    assert.equal(silent.pathname, '/auth/login');
    assert.equal(silent.searchParams.get('prompt'), 'none');
    // An embedded sign-in has no OpenDesign browser session, so the silent attempt misses and one hosted sign-in follows.
    const silentReturn = new URL(silent.searchParams.get('returnTo')!, origin);
    silentReturn.searchParams.set('od_sso', 'miss');
    const afterMiss = await app.request(silentReturn, { headers: { ...headers, accept: 'text/html' } });
    assert.equal(afterMiss.status, 302);
    const login = new URL(afterMiss.headers.get('location')!, origin);
    assert.equal(login.searchParams.get('prompt'), 'login');
    const returnTo = new URL(login.searchParams.get('returnTo')!, origin);
    assert.equal(returnTo.pathname, '/auth/upgrade-handoff');
    assert.equal(returnTo.searchParams.get('targetPath'), '/dashboard');
    assert.equal(returnTo.searchParams.get('expectedExternalWorkspaceId'), 'workspace-fixture');
    assert.equal(returnTo.searchParams.get('reproof'), 'login');
    // If that sign-in still produced no proof, the notice appears once instead of starting again.
    const notice = await app.request(returnTo, { headers: { ...headers, accept: 'text/html' } });
    assert.equal(notice.status, 401);
    const text = await notice.text();
    assert.match(text, /fresh sign-in before opening billing/);
    assert.doesNotMatch(text, /select the intended workspace/);
    assert.deepEqual(tickets, []);
  });

  it('stores an AMR session proof returned by embedded email sign-in so billing opens directly', async () => {
    const saved: Array<{ tokenHash: string; proof: string; expiresAt: string | undefined }> = [];
    let proofBody: Record<string, unknown> = {
      sessionProof: ' embedded-proof ', sessionProofExpiresAt: '2099-01-01T00:00:00.000Z',
    };
    const f = fixture(
      action => action === 'start' ? Response.json({ kind: 'password' }) : Response.json({ ...result, ...proofBody }),
      undefined,
      async (tokenHash, proof, expiresAt) => {
        saved.push({ tokenHash, proof, expiresAt });
        await f.cache.set(oneTapSessionProofCacheKey(tokenHash), proof, 3600);
      },
    );
    await f.begin();
    await f.post('start', { email });
    const token = await f.assertSession(await f.post('password', { password: 'fixture-password' }));
    assert.deepEqual(saved, [{ tokenHash: sha256Hex(token), proof: 'embedded-proof', expiresAt: '2099-01-01T00:00:00.000Z' }]);

    const tickets: string[] = [];
    const app = createAuthRoutes({
      config: config({ OPENDESIGN_CONSOLE_URL: 'https://accounts.example.test' }), store: f.store, cache: f.cache,
      amrIdentity: billingIdentity(tickets), oidc: {} as OidcService,
    });
    const billing = await app.request(`${origin}/auth/upgrade-handoff?targetPath=%2Fdashboard&billing=plan&requireAuth=1&expectedExternalWorkspaceId=workspace-fixture`, {
      headers: { cookie: `om_session=${token}`, accept: 'text/html' },
    });
    assert.equal(billing.status, 302);
    assert.equal(billing.headers.get('location'), 'https://accounts.example.test/handoff?ticket=1');
    assert.deepEqual(tickets, ['embedded-proof']);

    // A malformed or missing proof never blocks the sign-in itself.
    for (const malformed of [{ sessionProof: '' }, { sessionProof: 42 }, { sessionProof: 'x'.repeat(4097) }, {}]) {
      proofBody = malformed;
      saved.length = 0;
      await f.begin();
      await f.post('start', { email });
      await f.assertSession(await f.post('password', { password: 'fixture-password' }));
      assert.deepEqual(saved, []);
    }
  });

  it('signs in even when storing the optional proof fails', async () => {
    const f = fixture(
      action => action === 'start' ? Response.json({ kind: 'password' }) : Response.json({ ...result, sessionProof: 'embedded-proof' }),
      undefined,
      async () => { throw new Error('cache unavailable'); },
    );
    await f.begin();
    await f.post('start', { email });
    const token = await f.assertSession(await f.post('password', { password: 'fixture-password' }));
    assert.equal(await f.cache.get(oneTapSessionProofCacheKey(sha256Hex(token))), null);
  });

  function mountedAuth(settings: ReturnType<typeof config>, store: InMemoryAuthStore, cache: InMemoryAuthCache) {
    const amrIdentity = {
      verifyAndEnrichAuthContext: async (_store: unknown, auth: object) => ({ ...auth, ...identity }),
      isOneTapConfigured: () => false,
      resolveAndProjectLogin: async () => ({
        membership: await store.projectAmrUserAndWorkspace({
          oidcSub: identity.authUserId, appUserId: identity.appUserId, email, displayName: identity.name,
          externalWorkspaceId: 'workspace-fixture', workspaceName: 'Fixture', workspaceType: 'personal', role: 'owner',
        }),
        identity,
      }),
    } as unknown as AmrIdentityClient;
    const routes = createAuthRoutes({
      config: settings, store, cache, amrIdentity, oidc: {} as OidcService,
      amrPilotAuth: { resolveIdentity: async () => ({ actor: 'actor-fixture', workspace: 'workspace-fixture' }) } as never,
    });
    const app = new Hono();
    installMergedSite(app, settings);
    return app.route('/', routes);
  }

  it('rejects an enrollment outside the merged origin list or a browser-facing service target', () => {
    const mounted = {
      APP_MERGED_SITE_ORIGIN: 'https://one.example.test,https://two.example.test',
      APP_MERGED_SITE_GATEWAY_HOST: 'gateway.example.test', APP_MERGED_SITE_PASSTHROUGH: 'true',
    };
    assert.throws(() => config(mounted), /AMR_EMBEDDED_AUTH_ORIGIN must exactly match one origin in APP_MERGED_SITE_ORIGIN/);
    assert.throws(() => config({ ...mounted, AMR_EMBEDDED_AUTH_ORIGIN: 'https://one.example.test',
      AMR_API_INTERNAL_URL: 'https://two.example.test' }), /separate HTTPS AMR_API_INTERNAL_URL/);
  });

  for (const prefix of ['', '/studio']) {
    it(`preserves every disabled logout cookie at ${prefix || '/'} with a stale attempt`, async () => {
      const site = 'https://merged.example.test';
      const host = 'gateway.example.test';
      const settings = config({
        APP_MERGED_SITE_ORIGIN: site, APP_MERGED_SITE_PASSTHROUGH: 'true', APP_MERGED_SITE_GATEWAY_HOST: host,
        AMR_EMBEDDED_AUTH_ENABLED: 'false',
      });
      const app = mountedAuth(settings, new InMemoryAuthStore(), new InMemoryAuthCache());
      const headers = new Headers({ host: prefix ? host : new URL(origin).host, origin: prefix ? site : origin });
      if (prefix) headers.set(MERGED_SITE_ORIGIN_HEADER, site);
      const logout = async () => {
        const response = await app.request(prefix + '/auth/logout', { method: 'POST', headers });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { ok: true });
        return response.headers.getSetCookie().map(value =>
          value.replace(/^om_oidc_intent=[a-zA-Z0-9_-]{24};/, 'om_oidc_intent=<nonce>;'));
      };
      const expired = 'Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax; Secure';
      const expected = [
        `om_session=; Path=${prefix || '/'}; ${expired}`,
        `om_oidc_intent=<nonce>; Path=${prefix || '/'}; Max-Age=604920; HttpOnly; SameSite=Lax; Secure`,
        `om_onetap_ctx=; Path=${prefix}/auth/one-tap; ${expired}`,
        `om_onetap_ctx=; Path=${prefix}/auth; ${expired}`,
      ];
      assert.deepEqual(await logout(), expected);
      headers.set('cookie', 'om_embedded_attempt=' + 'a'.repeat(43));
      assert.deepEqual(await logout(), expected);
    });
  }

  it('requires the enrolled HTTPS site, CSP target and isolated service to agree at startup', () => {
    const site = 'https://merged.example.test';
    const other = 'https://second.example.test';
    const scoped = {
      APP_MERGED_SITE_ORIGIN: other + ',' + site + '/', APP_MERGED_SITE_PASSTHROUGH: 'true',
      APP_MERGED_SITE_GATEWAY_HOST: 'gateway.example.test', AMR_EMBEDDED_AUTH_ORIGIN: site + '/',
      STUDIO_CSP_ENFORCE: undefined, STUDIO_CSP_ENFORCE_ORIGIN: site,
    };
    const settings = config(scoped);
    assert.equal(settings.AMR_EMBEDDED_AUTH_ORIGIN, site);
    assert.equal(settings.STUDIO_CSP_ENFORCE, false);
    assert.equal(embeddedAuthConfigured(settings), true);
    for (const target of [origin, other, site + ',' + other, undefined]) {
      assert.throws(() => config({ ...scoped, STUDIO_CSP_ENFORCE_ORIGIN: target }), /STUDIO_CSP_ENFORCE/);
    }
    for (const enrolled of [undefined, origin, other, site + ',' + other, 'https://unknown.example.test']) {
      assert.throws(() => config({ ...scoped, AMR_EMBEDDED_AUTH_ORIGIN: enrolled }), /AMR_EMBEDDED_AUTH_ORIGIN/);
    }
    assert.throws(() => config({ ...scoped, APP_MERGED_SITE_ORIGIN: undefined, STUDIO_CSP_ENFORCE_ORIGIN: origin }), /APP_MERGED_SITE_ORIGIN/);
    assert.throws(() => config({ ...scoped, STUDIO_CSP_ENFORCE: 'true' }), /cannot be combined/);
    assert.throws(() => config({ ...scoped, APP_MERGED_SITE_PASSTHROUGH: 'false' }), /passthrough/);
    const sameHost = origin + ':8443';
    assert.throws(() => config({ ...scoped, APP_MERGED_SITE_ORIGIN: sameHost, STUDIO_CSP_ENFORCE_ORIGIN: sameHost,
      AMR_EMBEDDED_AUTH_ORIGIN: sameHost }), /isolated from the application/);
    const publish = 'https://publish.example.test';
    const game = 'https://game.example.test';
    for (const service of [origin, site, other, 'http://service.example.test', settings.PREVIEW_PUBLIC_ORIGIN, publish, game]) {
      assert.throws(() => config({ ...scoped, AMR_API_INTERNAL_URL: service,
        WEB_PUBLISH_PUBLIC_ORIGIN: publish, APP_GAME_PREVIEW_ORIGIN: game }), /separate HTTPS AMR_API_INTERNAL_URL/);
    }
  });

  for (const [prefix, scoped] of [['', false], ['/studio', false], ['/workspace', false], ['/studio', true]] as const) {
    it(`scopes embedded sign-in, session reload and logout to ${prefix || '/'} with ${scoped ? 'scoped' : 'global'} CSP`, async t => {
      const site = prefix ? 'https://merged.example.test' : origin;
      const host = prefix ? 'gateway.example.test' : new URL(origin).host;
      const settings = config(prefix ? {
        APP_MERGED_SITE_ORIGIN: `https://second.example.test,${site}`, AMR_EMBEDDED_AUTH_ORIGIN: site + '/',
        ...(scoped ? { STUDIO_CSP_ENFORCE: 'false', STUDIO_CSP_ENFORCE_ORIGIN: site } : {}),
        APP_MERGED_SITE_PAGE_PREFIX: prefix, APP_MERGED_SITE_PASSTHROUGH: 'true', APP_MERGED_SITE_GATEWAY_HOST: host,
      } : {});
      const forwarded: string[] = [];
      t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
        assert.equal(new URL(input).origin, prefix ? 'https://service.example.test' : 'https://idp.example.test');
        const path = new URL(input).pathname;
        forwarded.push(JSON.parse(String(init.body)).expectedOrigin);
        if (path.endsWith('/providers')) return Response.json({ providers: ['email'], turnstile: { enabled: false } });
        if (path.endsWith('/start')) return Response.json({ kind: 'password' });
        return Response.json(result);
      });
      const app = mountedAuth(settings, new InMemoryAuthStore(), new InMemoryAuthCache());
      const headers = new Headers({
        host, origin: site, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'x-forwarded-for': '192.0.2.1',
      });
      if (prefix) headers.set(MERGED_SITE_ORIGIN_HEADER, site);
      const url = `https://${host}${prefix}/auth`;
      const post = (path: string, body = {}) => app.request(`${url}/${path}`, {
        method: 'POST', headers, body: JSON.stringify(body),
      });
      headers.set('origin', 'https://other.example.test');
      assert.equal((await post('embedded/begin')).status, 403);
      if (prefix) {
        const other = 'https://second.example.test';
        for (const [announced, browser, forwardedHost] of [
          [other, other, host], [site, other, host], [other, site, host],
          [site, site, new URL(other).host], [site, site, host + ', ' + host],
        ] as const) {
          headers.set('x-forwarded-host', forwardedHost);
          headers.set(MERGED_SITE_ORIGIN_HEADER, announced);
          headers.set('origin', browser);
          const rejected = await post('embedded/begin');
          assert.ok([403, 404].includes(rejected.status));
          assert.deepEqual(rejected.headers.getSetCookie(), []);
        }
        const legacyHeaders = new Headers(headers);
        legacyHeaders.set('host', new URL(origin).host);
        legacyHeaders.set('x-forwarded-host', host);
        legacyHeaders.set('origin', site);
        legacyHeaders.set(MERGED_SITE_ORIGIN_HEADER, site);
        const legacy = await app.request(origin + '/auth/embedded/begin', { method: 'POST', headers: legacyHeaders });
        assert.equal(legacy.status, 403);
        headers.delete('x-forwarded-host');
        headers.set(MERGED_SITE_ORIGIN_HEADER, site);
        headers.set('origin', origin);
        assert.equal((await post('embedded/begin')).status, 403);
        assert.equal((await app.request(origin + '/auth/embedded/begin', {
          method: 'POST', headers: { origin, 'x-forwarded-for': '192.0.2.1' },
        })).status, 403);
        headers.set(MERGED_SITE_ORIGIN_HEADER, 'https://other.example.test');
        headers.set('origin', 'https://other.example.test');
        assert.equal((await post('embedded/begin')).status, 403);
        headers.set(MERGED_SITE_ORIGIN_HEADER, site);
      }
      assert.deepEqual(forwarded, []);
      headers.set('origin', site);
      function scopedCookie(response: Response, name: string, path: string) {
        const value = response.headers.getSetCookie().find(cookie => cookie.startsWith(name + '='));
        assert.ok(value);
        assert.ok(value.includes(`; Path=${path};`));
        assert.doesNotMatch(value, /; Domain=/i);
        assert.match(value, /HttpOnly/);
        assert.match(value, /Secure/);
        return value.split(';')[0]!;
      }
      const begin = await post('embedded/begin');
      assert.equal(begin.status, 200);
      const attempt = scopedCookie(begin, 'om_embedded_attempt', prefix + '/auth');
      headers.set('cookie', attempt);
      headers.set('x-embedded-attempt', (await begin.json()).attemptId);
      assert.equal((await post('embedded/start', { email })).status, 200);
      const login = await post('embedded/password', { password: 'fixture-password' });
      assert.equal(login.status, 200);
      assert.deepEqual(forwarded, [site, site, site]);
      const session = scopedCookie(login, 'om_session', prefix || '/');
      assert.equal(scopedCookie(login, 'om_embedded_attempt', prefix + '/auth'), attempt);
      headers.set('cookie', attempt + '; ' + session);
      const finish = await post('embedded/finish');
      assert.equal(scopedCookie(finish, 'om_embedded_attempt', prefix + '/auth'), 'om_embedded_attempt=');
      headers.set('cookie', session);
      const reload = () => app.request(url + '/me', { headers });
      assert.equal((await (await reload()).json()).user.appUserId, identity.appUserId);
      const pending = await post('embedded/begin');
      headers.set('cookie', session + '; ' + scopedCookie(pending, 'om_embedded_attempt', prefix + '/auth'));
      const logout = await post('logout');
      assert.equal(scopedCookie(logout, 'om_embedded_attempt', prefix + '/auth'), 'om_embedded_attempt=');
      assert.equal(logout.status, 200);
      assert.equal(scopedCookie(logout, 'om_session', prefix || '/'), 'om_session=');
      assert.equal((await reload()).status, 401);
    });
  }

  it('stores the embedded proof through the mounted auth routes with the One Tap expiry rules', async t => {
    for (const [expiresAt, stored] of [
      [new Date(Date.now() + 10 * 60_000).toISOString(), true],
      [new Date(Date.now() - 1_000).toISOString(), false],
    ] as const) {
      const store = new InMemoryAuthStore();
      const cache = new InMemoryAuthCache();
      const fetchMock = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
        const action = new URL(String(input)).pathname.split('/').at(-1);
        if (action === 'providers') return Response.json({ providers: ['email'], turnstile: { enabled: false } });
        if (action === 'start') return Response.json({ kind: 'password' });
        return Response.json({ ...result, sessionProof: 'mounted-proof', sessionProofExpiresAt: expiresAt });
      });
      const app = mountedAuth(config(), store, cache);
      let cookie = '';
      let attemptId = '';
      const post = (action: string, body: object = {}) => app.request(`${origin}/auth/embedded/${action}`, {
        method: 'POST', body: JSON.stringify(body), headers: {
          'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin',
          'x-forwarded-for': '192.0.2.1', cookie, 'x-embedded-attempt': attemptId,
        },
      });
      const begin = await post('begin');
      assert.equal(begin.status, 200);
      cookie = begin.headers.getSetCookie()[0]!.split(';')[0]!;
      attemptId = (await begin.json()).attemptId;
      assert.equal((await post('start', { email })).status, 200);
      const signedIn = await post('password', { password: 'fixture-password' });
      assert.equal(signedIn.status, 200);
      const token = signedIn.headers.getSetCookie().find(value => value.startsWith('om_session='))!.split(';')[0]!.slice('om_session='.length);
      assert.equal(await cache.get(oneTapSessionProofCacheKey(sha256Hex(token))), stored ? 'mounted-proof' : null);
      fetchMock.mock.restore();
    }
  });

  it('holds the registration flow identifier server-side through verification and completion', async () => {
    const f = fixture(action => {
      if (action === 'start') return Response.json({ kind: 'register', stage: 'verify', email, needsName: true, flowId: 'internal-flow' });
      if (action === 'verify') return Response.json({ kind: 'register', stage: 'profile', email, needsName: true });
      return Response.json(result);
    });
    await f.begin();
    assert.deepEqual(await (await f.post('start', { email })).json(), { kind: 'register', stage: 'verify', email, needsName: true });
    assert.equal((await f.post('complete', { name: 'Fixture', password: 'fixture-password' })).status, 409);
    // Start again after invalid action consumed the attempt.
    await f.begin();
    await f.post('start', { email });
    const verified = await f.post('verify', { otp: '123456' });
    assert.equal(verified.status, 200);
    assert.equal(f.store.sessions.size, 0);
    await f.assertSession(await f.post('complete', { name: 'Fixture', password: 'fixture-password' }));
    assert.equal(f.requests.find(request => request.action === 'verify')?.flowId, 'internal-flow');
    assert.equal(f.requests.find(request => request.action === 'complete')?.flowId, 'internal-flow');
  });

  it('cancels a pending login before a delayed authoritative success can establish a session', async () => {
    let release!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const f = fixture(async action => {
      if (action === 'start') return Response.json({ kind: 'password' });
      entered();
      await pending;
      return Response.json(result);
    });
    await f.begin();
    await f.post('start', { email });
    const login = f.post('password', { password: 'fixture-password' });
    await started;
    assert.equal((await f.post('cancel')).status, 204);
    release();
    assert.equal((await login).status, 409);
    assert.equal(f.store.sessions.size, 0);
  });

  it('revokes a session if the modal is canceled after the credential response but before confirmation', async () => {
    const f = fixture(action => action === 'start' ? Response.json({ kind: 'password' }) : Response.json(result));
    await f.begin();
    await f.post('start', { email });
    const response = await f.post('password', { password: 'fixture-password' });
    const token = await f.assertSession(response);
    assert.equal((await f.post('cancel')).status, 204);
    assert.equal(await resolveBrowserSession(f.store, token, { authMode: 'oidc', cache: f.cache }), null);
  });

});

it('retains the explicit GIS context until confirmation, cancels an unconfirmed session and preserves a confirmed one', () => checkExplicitGoogle(''));
it('uses the merged origin for explicit Google challenge and exchange under Studio', () => checkExplicitGoogle('/studio'));

it('checks the original browser origin throughout explicit One Tap under scoped CSP', () => checkExplicitGoogle('/studio', true));

async function checkExplicitGoogle(prefix: string, scoped = false) {
  const service = 'https://idp.example.test';
  const site = prefix ? 'https://site.example.test' : origin;
  const gateway: Record<string, string> = prefix ? { host: 'gateway.example.test', [MERGED_SITE_ORIGIN_HEADER]: site } : { host: new URL(site).host };
  const settings = config({
    ...(prefix ? { APP_MERGED_SITE_ORIGIN: site, APP_MERGED_SITE_GATEWAY_HOST: gateway.host, APP_MERGED_SITE_PASSTHROUGH: 'true' } : {}),
    STUDIO_CSP_ENFORCE: scoped ? 'false' : 'true',
    ...(scoped ? { STUDIO_CSP_ENFORCE_ORIGIN: site, APP_MERGED_SITE_ORIGIN: site + ',https://second.example.test' } : {}),
    AMR_EMBEDDED_AUTH_ENABLED: 'true', AMR_EMBEDDED_AUTH_ORIGIN: prefix ? site : service,
    AMR_EMBEDDED_AUTH_CLIENT_ID: 'fixture-client', AMR_EMBEDDED_AUTH_CLIENT_SECRET: 'a'.repeat(32),
    OPENGAME_INTERNAL_API_TOKEN: 'p'.repeat(32),
  });
  const store = new InMemoryAuthStore();
  const cache = new InMemoryAuthCache();
  let attempt = 0;
  const amrIdentity = new AmrIdentityClient({
    apiUrl: service, internalToken: 'identity-fixture',
    oneTapApiUrl: service, oneTapInternalToken: 'onetap-fixture',
    cache,
    fetcher: async (input, init) => {
      const pathname = new URL(String(input)).pathname;
      if (pathname.endsWith('/challenge') || pathname.endsWith('/exchange')) {
        assert.equal(JSON.parse(String(init?.body)).expectedOrigin, site);
      }
      if (pathname.endsWith('/challenge')) return Response.json({
        challengeId: `fixture-${++attempt}`, nonce: 'fixture-nonce', clientId: 'fixture-client', expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
      if (pathname.endsWith('/exchange')) return Response.json({
        ok: true, authUserId: 'ba_fixture', appUserId: 'app_fixture', email: 'fixture@example.test',
        name: 'Fixture', image: null, isNewUser: false, planTier: 'free',
      });
      if (pathname.endsWith('/identity/ba_fixture')) return Response.json({
        active: true, status: 'active', authUserId: 'ba_fixture', appUserId: 'app_fixture', email: 'fixture@example.test',
        name: 'Fixture', image: null, workspace: { workspaceId: 'ws_fixture', workspaceName: 'Fixture', workspaceType: 'personal', workspaceMemberId: 'wm_fixture', role: 'owner', lifecycleState: 'active', effectiveWriteAccess: 'writable' },
      });
      return new Response(null, { status: 404 });
    },
  });
  const pilot = new AmrPilotAuthClient({
    baseUrl: service, serviceToken: 'fixture-service',
    fetch: async () => Response.json({ actor: 'actor_fixture', workspace: 'ws_fixture', status: 'active' }),
  });
  const app = new Hono();
  installMergedSite(app, settings);
  app.route('/', createAuthRoutes({ config: settings, store, cache, amrIdentity, amrPilotAuth: pilot }));
  const post = (path: string, body: object, cookie = '', challengeId?: string) =>
    app.request(prefix + path, { method: 'POST', headers: {
      ...gateway, Origin: site, 'content-type': 'application/json', Cookie: cookie,
      ...(challengeId ? { 'x-one-tap-challenge': challengeId } : {}),
    }, body: JSON.stringify(body) });

  function cookieValue(response: Response, name: string) {
    const header = response.headers.getSetCookie().find(value => value.startsWith(name + '='));
    assert.ok(header);
    return decodeURIComponent(header.split(';')[0]!.slice(name.length + 1));
  }

  const denied = async (path: string, body: object, cookie = '') => {
    for (const [mount, headers] of [
      [prefix, { ...gateway, origin }],
      [prefix, { ...gateway, origin: 'https://second.example.test', [MERGED_SITE_ORIGIN_HEADER]: 'https://second.example.test' }],
      ['', { host: new URL(origin).host, origin }],
    ] as const) {
      const response = await app.request(mount + '/auth/one-tap' + path, {
        method: 'POST', headers: { ...headers, cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal(response.status, 403);
      assert.deepEqual(response.headers.getSetCookie(), []);
    }
  };
  if (scoped) {
    await denied('/challenge', { explicit: true });
    assert.equal(attempt, 0);
    await denied('/cancel', {});
    await denied('/finish', {});
  }

  for (const terminal of ['cancel', 'finish'] as const) {
    const challenge = await post('/auth/one-tap/challenge', { explicit: true });
    assert.equal(challenge.status, 200);
    const { challengeId } = await challenge.json() as { challengeId: string };
    const name = oneTapChallengeCookieName(challengeId);
    const value = cookieValue(challenge, name);
    if (scoped) await denied('', { challengeId, idToken: 'fixture-token' }, `${name}=${value}`);
    const exchange = await post('/auth/one-tap', { challengeId, idToken: 'fixture-token' }, `${name}=${value}`);
    assert.equal(exchange.status, 200);
    const issuedContext = exchange.headers.getSetCookie().find(header => header.startsWith(name + '='));
    assert.ok(issuedContext && !issuedContext.includes('Max-Age=0'), 'Explicit context survives exchange until account confirmation');
    const session = cookieValue(exchange, SESSION_COOKIE_NAME);
    const cookie = `${name}=${value}; ${SESSION_COOKIE_NAME}=${session}`;
    assert.equal((await post(`/auth/one-tap/${terminal}`, {}, cookie, challengeId)).status, 204);
    if (terminal === 'finish') {
      // Stale modal cleanup must not revoke a session whose confirmation completed.
      assert.equal((await post('/auth/one-tap/cancel', {}, cookie, challengeId)).status, 204);
    }
    const probe = await app.request(prefix + '/auth/session', { headers: { ...gateway, Cookie: `${SESSION_COOKIE_NAME}=${session}` } });
    const status = await probe.json() as { authenticated: boolean };
    assert.equal(status.authenticated, terminal === 'finish');
  }
}
