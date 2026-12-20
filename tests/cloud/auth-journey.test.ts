import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { SignJWT, createLocalJWKSet, exportJWK } from 'jose';
import { Hono } from 'hono';
import {
  InMemoryAuthCache,
  InMemoryAuthStore,
  OidcService,
  SESSION_COOKIE_NAME,
  createAuthRoutes,
  type AuthEnv,
} from '../../src/auth/index.ts';
import { finishOidcProbe, OidcAttempt } from '../../src/auth/oidc-diagnostics.ts';
import type { CloudTrackingHandle } from '../../src/cloud-tracking.ts';
import { parseConfig, type AppConfig } from '../../src/infra/config.ts';
import { createBrowserSession, resolveTrackingAttestationSecret } from '../../src/auth/session.ts';
import { createApiApp, type ApiEventBusPort, type ApiQueuesPort } from '../../src/entrypoints/api.ts';
import { MockModelGateway } from '../../src/services/mock-model-adapter.ts';
import type { StoragePort } from '../../src/contracts/storage.ts';
import type { Database } from '../../src/db/client.ts';

function makeConfig(overrides: Record<string, string | undefined> = {}): AppConfig {
  return parseConfig({
    NODE_ENV: 'test',
    WORKER_ROLE: 'api',
    APP_PUBLIC_ORIGIN: 'https://motion.example.test',
    AUTH_MODE: 'oidc',
    OIDC_ISSUER: 'https://idp.example.test',
    OIDC_CLIENT_ID: 'openmotion-cloud-client',
    OIDC_CLIENT_SECRET: 'ephemeral-test-client-secret',
    SESSION_SECRET: '0'.repeat(32),
    MODEL_GATEWAY_MODE: 'mock',
    DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/openmotion',
    REDIS_URL: 'redis://127.0.0.1:6379',
    ...overrides,
  });
}

async function createOidcHarness(options: { cloudTracking?: Pick<CloudTrackingHandle, 'trackAuthJourneyStage'> } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicJwk = await exportJWK(publicKey);
  const kid = 'journey-test-kid';
  publicJwk.kid = kid;
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';
  const jwks = createLocalJWKSet({ keys: [publicJwk] });
  let latestNonce = '';
  const config = makeConfig();
  const store = new InMemoryAuthStore();
  const cache = new InMemoryAuthCache();
  const oidc = new OidcService({
    issuer: 'https://idp.example.test',
    clientId: 'openmotion-cloud-client',
    clientSecret: 'ephemeral-test-client-secret',
    callbackUrl: 'https://motion.example.test/auth/callback',
    scopes: 'openid profile email',
    claimSub: 'sub',
    claimEmail: 'email',
    claimName: 'name',
    discovery: {
      issuer: 'https://idp.example.test',
      authorization_endpoint: 'https://idp.example.test/authorize',
      token_endpoint: 'https://idp.example.test/token',
      jwks_uri: 'https://idp.example.test/jwks.json',
    },
    jwks,
    fetcher: async () => {
      const idToken = await new SignJWT({
        sub: 'journey-user-sub',
        email: 'journey@example.test',
        name: 'Journey Player',
        nonce: latestNonce,
      })
        .setProtectedHeader({ alg: 'RS256', kid })
        .setIssuedAt()
        .setIssuer('https://idp.example.test')
        .setAudience('openmotion-cloud-client')
        .setExpirationTime('1h')
        .sign(privateKey);
      return Response.json({ id_token: idToken });
    },
  }, cache);
  const app = new Hono<AuthEnv>();
  app.route('/', createAuthRoutes({ config, store, cache, oidc, cloudTracking: options.cloudTracking as CloudTrackingHandle | undefined }));
  return {
    app, config, store, cache, oidc,
    setLatestNonce(value: string) { latestNonce = value; },
  };
}

function extractCookieValue(setCookieHeaders: string[], name: string): string | null {
  for (const header of setCookieHeaders) {
    const match = new RegExp(`^${name}=([^;]*)`).exec(header.trim());
    if (match) return decodeURIComponent(match[1]);
  }
  return null;
}

describe('Auth journey instrumentation', () => {
  it('emits first_probe_succeeded once when the HTML fallback consumes the callback marker', async (t: TestContext) => {
    const { config, store, cache, oidc, setLatestNonce } = await createOidcHarness();
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'om-oidc-probe-'));
    await mkdir(path.join(tmpRoot, 'studio/build'), { recursive: true });
    await writeFile(path.join(tmpRoot, 'studio/build/index.html'), '<!doctype html><html><head></head><body>Studio</body></html>');
    t.after(async () => rm(tmpRoot, { recursive: true, force: true }));

    const events: Array<{ event: string; properties: Record<string, unknown> }> = [];
    const { app, cloudTracking } = createApiApp({
      config,
      db: {} as Database,
      storage: {} as StoragePort,
      queues: {} as ApiQueuesPort,
      eventBus: {} as ApiEventBusPort,
      authStore: store,
      authCache: cache,
      oidc,
      gateway: new MockModelGateway(),
      runtimeRoot: tmpRoot,
      trackingEnv: {
        APP_TRACKING_ENABLED: '1',
        APP_POSTHOG_TOKEN: 'phc_test_fixture',
        APP_POSTHOG_HOST: 'https://us.i.posthog.com',
        APP_TRACKING_ENV: 'test',
        APP_TRACKING_TEST_RUN_ID: '44444444-4444-4444-8444-444444444444',
      },
      trackingOptions: {
        posthogFetch: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as { batch?: Array<{ event: string; properties: Record<string, unknown> }> };
          events.push(...(body.batch ?? []));
          return Response.json({ status: 1 });
        },
      },
    });
    t.after(() => cloudTracking.shutdown({ timeoutMs: 2000 }));

    const login = await app.request('/auth/login?returnTo=%2Fexplore');
    assert.equal(login.status, 302);
    const authorize = new URL(login.headers.get('location')!);
    setLatestNonce(authorize.searchParams.get('nonce')!);
    const state = authorize.searchParams.get('state')!;
    const txCookie = extractCookieValue(login.headers.getSetCookie(), 'om_oidc_tx');
    assert.ok(txCookie);
    const callback = await app.request(`/auth/callback?code=ok&state=${state}`, {
      headers: { Cookie: `om_oidc_tx=${txCookie}` },
    });
    assert.equal(callback.status, 302);
    const probeCookie = callback.headers.getSetCookie().find(header => header.startsWith('om_oidc_probe='))?.split(';')[0];
    const sessionCookie = callback.headers.getSetCookie().find(header => header.startsWith(`${SESSION_COOKIE_NAME}=`))?.split(';')[0];
    assert.ok(probeCookie);
    assert.ok(sessionCookie);

    const html = await app.request('/explore', { headers: { Cookie: `${sessionCookie}; ${probeCookie}` } });
    assert.equal(html.status, 200);
    assert.match(html.headers.get('set-cookie') ?? '', /om_oidc_probe=.*Max-Age=0/);

    await cloudTracking.shutdown({ timeoutMs: 2000 });
    const probes = events.filter(event => event.event === 'auth_journey_stage_reached' && event.properties.stage === 'first_probe_succeeded');
    assert.equal(probes.length, 1);
  });

  it('clears probe cookies without emitting journey events when request tracking is suppressed', async () => {
    const events: Array<Record<string, unknown>> = [];
    const tracking = {
      trackAuthJourneyStage: (_actor: unknown, properties: Record<string, unknown>) => {
        events.push(properties);
        return true;
      },
    } as unknown as Pick<CloudTrackingHandle, 'trackAuthJourneyStage'>;
    const harness = await createOidcHarness({ cloudTracking: tracking });
    const membership = harness.store.seedWorkspace({});
    const session = await createBrowserSession(harness.store, {
      userId: membership.user.id,
      workspaceId: membership.workspace.id,
    });

    const makeProbeCookie = () => {
      const attempt = new OidcAttempt(false);
      attempt.journeyId = randomUUID();
      return attempt.probeCookie(harness.config)!.split(';')[0]!;
    };
    const suppressedRequests: Array<{ path: string; headers: Record<string, string> }> = [
      { path: '/auth/session', headers: { DNT: '1' } },
      { path: '/auth/session', headers: { 'Sec-GPC': '1' } },
      { path: '/auth/session?tracking=off', headers: {} },
    ];
    for (const request of suppressedRequests) {
      const response = await harness.app.request(request.path, {
        headers: {
          ...request.headers,
          Cookie: `${SESSION_COOKIE_NAME}=${session.token}; ${makeProbeCookie()}`,
        },
      });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('set-cookie') ?? '', /om_oidc_probe=.*Max-Age=0/);
      assert.equal(events.length, 0);
    }

    const control = await harness.app.request('/auth/session', {
      headers: {
        Cookie: `${SESSION_COOKIE_NAME}=${session.token}; ${makeProbeCookie()}`,
      },
    });
    assert.equal(control.status, 200);
    assert.match(control.headers.get('set-cookie') ?? '', /om_oidc_probe=.*Max-Age=0/);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.stage, 'first_probe_succeeded');

    const me = await harness.app.request('/auth/me', {
      headers: {
        DNT: '1',
        Cookie: `${SESSION_COOKIE_NAME}=${session.token}; ${makeProbeCookie()}`,
      },
    });
    assert.equal(me.status, 200);
    assert.match(me.headers.get('set-cookie') ?? '', /om_oidc_probe=.*Max-Age=0/);
    assert.equal(events.length, 1);
  });

  it('propagates one journey id from OIDC begin into the transaction record', async () => {
    const cache = new InMemoryAuthCache();
    const oidc = new OidcService({
      issuer: 'https://idp.example.test',
      clientId: 'client',
      callbackUrl: 'https://motion.example.test/auth/callback',
      scopes: 'openid',
      claimSub: 'sub',
      claimEmail: 'email',
      claimName: 'name',
      discovery: {
        issuer: 'https://idp.example.test',
        authorization_endpoint: 'https://idp.example.test/authorize',
        token_endpoint: 'https://idp.example.test/token',
      },
    }, cache);
    const journeyId = '11111111-1111-4111-8111-111111111111';
    const events: Array<Record<string, unknown>> = [];
    const login = await oidc.startLogin('/studio', {
      journeyId,
      trackingSuppressed: false,
      v2Handoff: { hook_id: 'header_signin', entry_id: journeyId, attempt_id: '22222222-2222-4222-8222-222222222222' },
      onJourneyStage: event => events.push(event),
    });
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], {
      journeyId,
      stage: 'oidc_begin',
      transport: 'oidc_redirect',
      hookId: 'header_signin',
      entryId: journeyId,
      attemptId: '22222222-2222-4222-8222-222222222222',
    });
    const transaction = JSON.parse((await cache.get(`om:oidc:tx:${login.state}`))!);
    assert.equal(transaction.journeyId, journeyId);
  });

  it('preserves metadata across all silent OIDC journey stages without URL attempt_id', async () => {
    const stages: Array<Record<string, unknown>> = [];
    const tracking = { trackAuthJourneyStage: (_actor: unknown, props: Record<string, unknown>) => { stages.push(props); return true; } } as unknown as Pick<CloudTrackingHandle, 'trackAuthJourneyStage'>;
    const harness = await createOidcHarness({ cloudTracking: tracking });
    const login = await harness.app.request('/auth/login?prompt=none&returnTo=/auth/silent-complete&hook_id=silent_sync');
    const authorize = new URL(login.headers.get('location')!);
    assert.equal(authorize.searchParams.has('attempt_id'), false);
    harness.setLatestNonce(authorize.searchParams.get('nonce')!);
    const state = authorize.searchParams.get('state')!;
    const callback = await harness.app.request(`/auth/callback?code=ok&state=${state}`, { headers: { Cookie: login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ') } });
    const expected = ['entry_start', 'oidc_begin', 'callback_received', 'code_exchanged', 'session_established'];
    const selected = expected.map(stage => stages.find(event => event.stage === stage));
    assert.ok(selected.every(Boolean));
    const journeyId = selected[0]!.journey_id;
    const entryId = selected[0]!.entry_id;
    const attemptId = selected[0]!.attempt_id;
    assert.match(String(journeyId), /^[0-9a-f-]{36}$/);
    assert.equal(selected[0]!.hook_id, 'other_hook');
    assert.match(String(entryId), /^[0-9a-f-]{36}$/);
    assert.match(String(attemptId), /^[0-9a-f-]{36}$/);
    for (const event of selected) {
      assert.equal(event!.journey_id, journeyId);
      assert.equal(event!.hook_id, 'other_hook');
      assert.equal(event!.entry_id, entryId);
      assert.equal(event!.attempt_id, attemptId);
    }
    const probeHeader = callback.headers.getSetCookie().find(value => value.startsWith('om_oidc_probe='));
    assert.ok(probeHeader);
    const probeEvents: Array<Record<string, unknown>> = [];
    finishOidcProbe(
      harness.config,
      { om_oidc_probe: extractCookieValue([probeHeader], 'om_oidc_probe')! },
      true,
      event => probeEvents.push(event),
    );
    assert.deepEqual(probeEvents, [{
      journeyId,
      stage: 'first_probe_succeeded',
      transport: 'oidc_silent',
      hookId: 'other_hook',
      entryId,
      attemptId,
    }]);
    const interactiveStages: Array<Record<string, unknown>> = [];
    const interactive = await createOidcHarness({ cloudTracking: { trackAuthJourneyStage: (_actor: unknown, props: Record<string, unknown>) => { interactiveStages.push(props); return true; } } as unknown as Pick<CloudTrackingHandle, 'trackAuthJourneyStage'> });
    const regular = await interactive.app.request('/auth/login?returnTo=/explore&hook_id=header_signin&entry_id=33333333-3333-4333-8333-333333333333');
    assert.equal(regular.status, 302);
    assert.equal(new URL(regular.headers.get('location')!).searchParams.has('attempt_id'), true);
    assert.equal(interactiveStages.find(event => event.stage === 'oidc_begin')?.hook_id, 'header_signin');
  });

  it('emits session_established only after a silent grant remains valid', async t => {
    const completeSilent = async (expireGrant: boolean) => {
      const stages: Array<Record<string, unknown>> = [];
      const tracking = {
        trackAuthJourneyStage: (_actor: unknown, props: Record<string, unknown>) => {
          stages.push(props);
          return true;
        },
      } as unknown as Pick<CloudTrackingHandle, 'trackAuthJourneyStage'>;
      const harness = await createOidcHarness({ cloudTracking: tracking });
      const login = await harness.app.request('/auth/login?prompt=none&returnTo=/auth/silent-complete');
      assert.equal(login.status, 302);
      const authorize = new URL(login.headers.get('location')!);
      harness.setLatestNonce(authorize.searchParams.get('nonce')!);
      const state = authorize.searchParams.get('state')!;
      if (expireGrant) {
        const original = harness.oidc.readSilentSession.bind(harness.oidc);
        let reads = 0;
        t.mock.method(harness.oidc, 'readSilentSession', async (txSecret: string) => {
          reads += 1;
          return reads === 1 ? original(txSecret) : null;
        });
      }
      const callback = await harness.app.request(`/auth/callback?code=ok&state=${state}`, {
        headers: { Cookie: login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ') },
      });
      return { callback, stages };
    };

    const expired = await completeSilent(true);
    assert.equal(expired.callback.status, 302);
    assert.equal(expired.stages.filter(stage => stage.stage === 'session_established').length, 0);

    const valid = await completeSilent(false);
    assert.equal(valid.callback.status, 302);
    assert.equal(valid.stages.filter(stage => stage.stage === 'session_established').length, 1);
  });

  it('suppresses journey events and probe cookies when tracking is off', () => {
    const attempt = new OidcAttempt(false);
    attempt.journeyId = '33333333-3333-4333-8333-333333333333';
    attempt.trackingSuppressed = true;
    assert.equal(attempt.probeCookie(makeConfig()), undefined);
    const events: unknown[] = [];
    assert.equal(finishOidcProbe(makeConfig(), {}, true, event => events.push(event)), undefined);
    assert.deepEqual(events, []);

    const tracked = new OidcAttempt(false);
    tracked.journeyId = '44444444-4444-4444-8444-444444444444';
    const marker = tracked.probeCookie(makeConfig());
    assert.ok(marker);
    const probeEvents: unknown[] = [];
    finishOidcProbe(makeConfig(), { om_oidc_probe: extractCookieValue([marker], 'om_oidc_probe')! }, true, event => probeEvents.push(event));
    assert.deepEqual(probeEvents, [{
      journeyId: tracked.journeyId,
      stage: 'first_probe_succeeded',
      transport: 'oidc_redirect',
    }]);
  });

  it('accepts the legacy four-part and previous six-part probe markers while emitting transport', () => {
    const config = makeConfig();
    const journeyId = '55555555-5555-4555-8555-555555555555';
    const attemptId = '66666666-6666-4666-8666-666666666666';
    const expires = String(Date.now() + 60_000);
    const sign = (value: string) => createHmac('sha256', resolveTrackingAttestationSecret(config))
      .update('oidc-return-probe:' + value).digest('base64url');
    const previous = ['interactive', attemptId, expires, journeyId, 'google_oauth'].join('.');
    const oldMarker = previous + '.' + sign(previous);
    const events: unknown[] = [];
    finishOidcProbe(config, { om_oidc_probe: oldMarker }, true, event => events.push(event));
    assert.deepEqual(events, [{ journeyId, stage: 'first_probe_succeeded', transport: 'oidc_redirect' }]);

    const legacy = ['interactive', attemptId, expires, sign(['interactive', attemptId, expires].join('.'))].join('.');
    const cleared = finishOidcProbe(config, { om_oidc_probe: legacy }, true, () => { throw new Error('legacy marker must not emit'); });
    assert.match(cleared ?? '', /^om_oidc_probe=; Path=\/; Max-Age=0;/);
  });
});
