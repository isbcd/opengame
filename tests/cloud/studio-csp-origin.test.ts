import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { encodeHtmlResponsePayload } from '../../src/entrypoints/static-compression.ts';
import { parseConfig } from '../../src/infra/config.ts';
import { STUDIO_CSP_REPORT_PATH } from '../../src/routes/csp-report.ts';
import {
  createMergedSiteTestApp, createMergedSiteTestRuntime, MERGED_ORIGIN, MERGED_SITE_BASE_ENV, PUBLIC_ORIGIN,
} from './merged-site-harness.ts';

const gateway = 'gateway.example.test';
const env = {
  APP_MERGED_SITE_ORIGIN: MERGED_ORIGIN,
  APP_MERGED_SITE_GATEWAY_HOST: gateway,
  APP_MERGED_SITE_PASSTHROUGH: 'true',
  PREVIEW_PUBLIC_ORIGIN: 'https://preview.example.test',
  TRUST_PROXY_HOPS: '1',
};
const login = {
  AMR_EMBEDDED_AUTH_ENABLED: 'true', AMR_EMBEDDED_AUTH_ORIGIN: 'https://idp.example.test',
  AMR_EMBEDDED_AUTH_CLIENT_ID: 'fixture-client', AMR_EMBEDDED_AUTH_CLIENT_SECRET: 'x'.repeat(32),
  OPENGAME_INTERNAL_API_TOKEN: 'p'.repeat(32), OPENDESIGN_INTERNAL_API_TOKEN: 'i'.repeat(32),
};
const legacy = { host: new URL(PUBLIC_ORIGIN).host };
const merged = { host: gateway, 'x-od-public-origin': MERGED_ORIGIN };

describe('Studio document policy per public origin', () => {
  let root: string;
  before(async () => { root = await createMergedSiteTestRuntime(); });
  after(() => rm(root, { recursive: true, force: true }));

  it('invalidates cached HTML when switching enforcement, rolling back or upgrading from a body-only ETag', async () => {
    const report = createMergedSiteTestApp(root, env);
    const enforce = createMergedSiteTestApp(root, { ...env, STUDIO_CSP_ENFORCE: 'true' });
    for (const [path, headers] of [['/', legacy], ['/studio/', merged]] as const) {
      const initial = await report.request(path, { headers });
      const oldTag = initial.headers.get('etag')!;
      const oldBody = await initial.text();
      const switched = await enforce.request(path, { headers: { ...headers, 'if-none-match': oldTag } });
      assert.equal(switched.status, 200);
      assert.equal(await switched.text(), oldBody);
      const newTag = switched.headers.get('etag')!;
      assert.notEqual(newTag, oldTag);
      const previousRelease = `"sha256:${createHash('sha256').update(oldBody).digest('hex')}"`;
      for (const tag of [newTag, previousRelease]) {
        assert.equal((await report.request(path, { headers: { ...headers, 'if-none-match': tag } })).status, 200);
      }
      assert.equal((await report.request(path, { headers: { ...headers, 'if-none-match': oldTag } })).status, 304);
    }
  });

  it('selects only an exact registered HTTPS origin and preserves global defaults when omitted', () => {
    const parse = (overrides: NodeJS.ProcessEnv) => parseConfig({ ...MERGED_SITE_BASE_ENV, ...env, ...overrides });
    const testCloud = { APP_DEPLOYMENT_MODE: 'cloud', APP_TRACKING_ENV: 'test', NODE_ENV: 'development' };
    assert.equal(parse({}).STUDIO_CSP_ENFORCE, false);
    assert.equal(parse(testCloud).STUDIO_CSP_ENFORCE, true);
    assert.equal(parse({ ...testCloud, STUDIO_CSP_ENFORCE_ORIGIN: MERGED_ORIGIN }).STUDIO_CSP_ENFORCE, false);
    for (const origin of [MERGED_ORIGIN, PUBLIC_ORIGIN]) {
      for (const flag of [undefined, '0', 'false']) {
        assert.equal(parse({ STUDIO_CSP_ENFORCE_ORIGIN: origin, STUDIO_CSP_ENFORCE: flag }).STUDIO_CSP_ENFORCE_ORIGIN, origin);
      }
      for (const flag of ['1', 'true']) {
        assert.throws(() => parse({ STUDIO_CSP_ENFORCE_ORIGIN: origin, STUDIO_CSP_ENFORCE: flag }), /STUDIO_CSP_ENFORCE_ORIGIN/);
      }
    }
    for (const origin of [
      '', ' ', '*', 'https://*.example.test', 'http://site.example.test', 'https://unknown.example.test',
      MERGED_ORIGIN + '/', MERGED_ORIGIN + '/studio', MERGED_ORIGIN + '?x', MERGED_ORIGIN + '#x',
      MERGED_ORIGIN + ':443', MERGED_ORIGIN + ':444', MERGED_ORIGIN + ',' + PUBLIC_ORIGIN,
      MERGED_ORIGIN + ' ' + PUBLIC_ORIGIN, 'https://user@site.example.test',
    ]) {
      assert.throws(() => parse({ STUDIO_CSP_ENFORCE_ORIGIN: origin }), /STUDIO_CSP_ENFORCE_ORIGIN/, origin);
    }
    assert.throws(() => parse({
      APP_MERGED_SITE_ORIGIN: MERGED_ORIGIN + ',https://second.example.test',
      APP_MERGED_SITE_PASSTHROUGH: 'false', STUDIO_CSP_ENFORCE_ORIGIN: PUBLIC_ORIGIN,
    }), /STUDIO_CSP_ENFORCE_ORIGIN requires passthrough/);
    const scoped = { STUDIO_CSP_ENFORCE_ORIGIN: MERGED_ORIGIN };
    for (const invalid of [
      { APP_MERGED_SITE_PASSTHROUGH: 'false' }, { APP_MERGED_SITE_ORIGIN: undefined },
      { TRUST_PROXY_HOPS: '0' }, { APP_MERGED_SITE_GATEWAY_HOST: undefined },
      { PREVIEW_PUBLIC_ORIGIN: MERGED_ORIGIN + ':444' }, { WEB_PUBLISH_PUBLIC_ORIGIN: MERGED_ORIGIN },
      { APP_GAME_PREVIEW_ORIGIN: MERGED_ORIGIN }, { PREVIEW_PUBLIC_ORIGIN: PUBLIC_ORIGIN },
    ]) assert.throws(() => parse({ ...scoped, ...invalid }), /INVALID_CONFIG/);
  });

  it('keeps concurrent responses, framing, report destinations and validators scoped to the selected origin', async () => {
    for (const target of [MERGED_ORIGIN, PUBLIC_ORIGIN]) {
      const app = createMergedSiteTestApp(root, { ...env, STUDIO_CSP_ENFORCE_ORIGIN: target });
      const visits = [false, true].flatMap(embed => [MERGED_ORIGIN, PUBLIC_ORIGIN].map(origin => {
        const site = origin === MERGED_ORIGIN;
        const other = site ? PUBLIC_ORIGIN : MERGED_ORIGIN;
        const prefix = site ? '/studio' : '';
        const headers = { ...(site ? merged : legacy), origin: other, referer: other + '/studio/' };
        const path = prefix + (embed ? '/?embed=1' : '/');
        const verify = (res: Response, status: number) => {
          assert.equal(res.status, status);
          const enforcing = origin === target;
          const sameOrigin = embed && status !== 404;
          const framing = sameOrigin ? "frame-ancestors 'self'" : "frame-ancestors 'none'";
          const full = res.headers.get(enforcing ? 'content-security-policy' : 'content-security-policy-report-only')!;
          const report = prefix + STUDIO_CSP_REPORT_PATH;
          assert.ok(full.includes(framing) && full.includes('report-uri ' + report + ';'));
          assert.match(full, /frame-src [^;]*https:\/\/idp\.example\.test/);
          assert.doesNotMatch(full, /challenges\.cloudflare\.com/);
          assert.equal(res.headers.get('reporting-endpoints'), `studio-csp="${origin}${report}"`);
          assert.equal(res.headers.get('x-frame-options'), sameOrigin ? 'SAMEORIGIN' : 'DENY');
          assert.match(res.headers.get('vary')!, /X-OD-Public-Origin/i);
          if (enforcing) assert.equal(res.headers.has('content-security-policy-report-only'), false);
          else assert.equal(res.headers.get('content-security-policy'), framing);
        };
        return { path, prefix, headers, verify };
      }));
      const tags = await Promise.all(visits.map(async ({ path, headers, verify }) => {
        const res = await app.request(path, { headers });
        verify(res, 200);
        assert.match(await res.text(), /data-embedded-auth="0"/);
        return res.headers.get('etag')!;
      }));
      assert.equal(new Set(tags).size, 4);
      await Promise.all(visits.map(async ({ path, prefix, headers, verify }, i) => {
        const head = await app.request(path, { method: 'HEAD', headers });
        verify(head, 200);
        assert.equal(head.headers.get('etag'), tags[i]);
        assert.equal(await head.text(), '');
        verify(await app.request(path, { method: 'HEAD', headers: { ...headers, 'if-none-match': tags[i] } }), 304);
        for (const tag of tags) {
          verify(await app.request(path, { headers: { ...headers, 'if-none-match': tag } }), tag === tags[i] ? 304 : 200);
        }
        const missing = await app.request(prefix + '/not-a-studio-route?embed=1', { headers });
        verify(missing, 404);
        assert.equal(missing.headers.get('cache-control'), 'no-store');
        assert.equal(missing.headers.has('etag'), false);
      }));
    }
  });

  it('distinguishes registered sites behind the same gateway and rejects stale validators on a policy change', async () => {
    const second = 'https://second.example.test';
    const sites = { ...env, APP_MERGED_SITE_ORIGIN: MERGED_ORIGIN + ',' + second };
    const scoped = createMergedSiteTestApp(root, { ...sites, STUDIO_CSP_ENFORCE_ORIGIN: MERGED_ORIGIN });
    const report = createMergedSiteTestApp(root, sites);
    const path = '/studio/?embed=1';
    const original = await report.request(path, { headers: merged });
    const switched = await scoped.request(path, { headers: { ...merged, 'if-none-match': original.headers.get('etag')! } });
    assert.equal(switched.status, 200);
    assert.equal(switched.headers.has('content-security-policy-report-only'), false);
    const headers = { ...merged, 'if-none-match': switched.headers.get('etag')! };
    const rollback = await report.request(path, { headers });
    const other = await scoped.request(path, { headers: { ...headers, 'x-od-public-origin': second } });
    for (const res of [rollback, other]) {
      assert.equal(res.status, 200);
      assert.equal(res.headers.has('content-security-policy-report-only'), true);
    }
    assert.equal(other.headers.get('reporting-endpoints'), `studio-csp="${second}/studio/api/security/csp-report"`);
  });

  it('rejects unrecognized or conflicting document origins without changing static assets', async () => {
    const app = createMergedSiteTestApp(root, { ...env, STUDIO_CSP_ENFORCE_ORIGIN: MERGED_ORIGIN });
    const invalid: Record<string, string>[] = [
      {}, { host: gateway }, { host: 'unknown.example.test' }, { ...merged, host: legacy.host },
      { ...merged, 'x-od-public-origin': PUBLIC_ORIGIN }, { ...merged, 'x-od-public-origin': MERGED_ORIGIN + ',' + MERGED_ORIGIN },
      { ...legacy, 'x-forwarded-host': gateway }, { ...merged, 'x-forwarded-host': gateway + ',' + legacy.host },
      { host: 'unknown.example.test', 'x-forwarded-host': legacy.host },
    ];
    for (const headers of invalid) {
      assert.equal((await app.request('/studio/', { headers })).status, 403);
    }
    const trusted = await app.request('/studio/', { headers: { ...merged, host: 'internal.example.test', 'x-forwarded-host': gateway } });
    assert.equal(trusted.status, 200);
    assert.match(trusted.headers.get('content-security-policy')!, /script-src/);
    const path = '/editor-assets/index-fixture.js';
    const before = await createMergedSiteTestApp(root, env).request(path, { headers: legacy });
    const after = await app.request(path, { headers: legacy });
    assert.equal(after.status, 200);
    assert.equal(after.headers.get('cache-control'), before.headers.get('cache-control'));
    assert.equal(after.headers.get('etag'), before.headers.get('etag'));
    assert.equal(await after.text(), await before.text());
  });

  it('limits the login hint, challenge policy and cached responses to the enforced site', async () => {
    for (const target of [MERGED_ORIGIN, PUBLIC_ORIGIN]) {
      const scoped = { ...env, STUDIO_CSP_ENFORCE_ORIGIN: target };
      const off = createMergedSiteTestApp(root, scoped);
      const on = createMergedSiteTestApp(root, { ...scoped, ...login });
      for (const [site, path, headers] of [[MERGED_ORIGIN, '/studio/', merged], [PUBLIC_ORIGIN, '/', legacy]] as const) {
        const enabled = site === target;
        const initial = await off.request(path, { headers });
        const previous = initial.headers.get('etag')!;
        const current = await on.request(path, { headers });
        const tag = current.headers.get('etag')!;
        assert.equal(current.status, 200);
        assert.equal(tag !== previous, enabled);
        assert.match(current.headers.get('vary')!, /(?:^|, )Origin(?:,|$)/i);
        if (enabled) {
          const mismatch = await on.request(path, { headers: { ...headers, origin: 'null', 'if-none-match': tag } });
          assert.equal(mismatch.status, 200);
          assert.match(await mismatch.text(), /data-embedded-auth="0"/);
          assert.doesNotMatch(mismatch.headers.get('content-security-policy')!, /challenges.cloudflare.com/);
        }
        assert.ok((await current.text()).includes(`data-embedded-auth="${enabled ? 1 : 0}"`));
        const conditional = { headers: { ...headers, 'if-none-match': tag } };
        const cached = await on.request(path, conditional);
        assert.equal(cached.status, 304);
        for (const res of [current, cached]) {
          assert.equal(res.headers.has('content-security-policy-report-only'), !enabled);
          const policy = res.headers.get('content-security-policy')!;
          for (const directive of ['script-src', 'frame-src', 'connect-src']) {
            const sources = policy.split('; ').find(item => item.startsWith(directive));
            assert.equal(Boolean(sources?.includes('https://challenges.cloudflare.com')), enabled);
          }
          assert.doesNotMatch(res.headers.get('content-security-policy-report-only') ?? '', /challenges.cloudflare.com/);
        }
        assert.equal((await off.request(path, conditional)).status, enabled ? 200 : 304);
        assert.equal((await on.request(path, { headers: { ...headers, 'if-none-match': previous } })).status, enabled ? 200 : 304);
      }
    }
  });

  it('requires exactly one enforcement mode and preserves the other login prerequisites', () => {
    const parse = (extra: NodeJS.ProcessEnv) => parseConfig({ ...MERGED_SITE_BASE_ENV, ...env, ...login, ...extra });
    for (const flag of [undefined, 'false', 'true']) {
      for (const site of [undefined, MERGED_ORIGIN, PUBLIC_ORIGIN]) {
        const settings = { STUDIO_CSP_ENFORCE: flag, STUDIO_CSP_ENFORCE_ORIGIN: site };
        if ((flag === 'true') === Boolean(site)) assert.throws(() => parse(settings), /INVALID_CONFIG/);
        else assert.equal(parse(settings).AMR_EMBEDDED_AUTH_ENABLED, true);
      }
    }
    const testCloud = { APP_DEPLOYMENT_MODE: 'cloud', APP_TRACKING_ENV: 'test', NODE_ENV: 'development' };
    assert.equal(parse(testCloud).STUDIO_CSP_ENFORCE, true);
    assert.equal(parse({ ...testCloud, STUDIO_CSP_ENFORCE_ORIGIN: MERGED_ORIGIN }).STUDIO_CSP_ENFORCE, false);
    for (const invalid of [
      { AUTH_MODE: 'dev' }, { AMR_EMBEDDED_AUTH_ORIGIN: undefined }, { AMR_EMBEDDED_AUTH_CLIENT_ID: undefined },
      { AMR_EMBEDDED_AUTH_CLIENT_SECRET: undefined }, { TRUST_PROXY_HOPS: '0' }, { PREVIEW_PUBLIC_ORIGIN: MERGED_ORIGIN },
      { OPENGAME_INTERNAL_API_TOKEN: undefined }, { OPENDESIGN_INTERNAL_API_TOKEN: undefined },
      { STUDIO_CSP_ENFORCE_ORIGIN: 'https://unknown.example.test' }, { APP_MERGED_SITE_PASSTHROUGH: 'false' },
    ]) assert.throws(() => parse({ STUDIO_CSP_ENFORCE_ORIGIN: MERGED_ORIGIN, ...invalid }), /INVALID_CONFIG/);
  });

  it('checks the original browser origin and the trusted site before starting embedded authentication', async t => {
    const second = 'https://second.example.test';
    const sites = { ...env, ...login, APP_MERGED_SITE_ORIGIN: MERGED_ORIGIN + ',' + second };
    const requests: string[] = [];
    t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
      assert.equal(input.origin, login.AMR_EMBEDDED_AUTH_ORIGIN);
      assert.ok(input.pathname.endsWith('/embedded/v1/providers'));
      requests.push(JSON.parse(String(init.body)).expectedOrigin);
      return Response.json({ providers: ['email'], turnstile: { enabled: false } });
    });
    const app = createMergedSiteTestApp(root, { ...sites, STUDIO_CSP_ENFORCE_ORIGIN: MERGED_ORIGIN });
    const post = (path: string, headers: Record<string, string>, server = app) => server.request(path + 'auth/embedded/begin', {
      method: 'POST', headers: { ...headers, 'x-forwarded-for': '192.0.2.1', 'content-type': 'application/json' }, body: '{}',
    });
    const invalid: Record<string, string>[] = [
      {}, { host: gateway }, { ...legacy, 'x-forwarded-host': gateway, 'x-od-public-origin': MERGED_ORIGIN },
      { ...merged, host: legacy.host }, { ...merged, 'x-forwarded-host': gateway + ',' + legacy.host },
      { ...merged, 'x-od-public-origin': MERGED_ORIGIN + ',' + second },
      { ...merged, 'x-od-public-origin': second }, { ...merged, origin: PUBLIC_ORIGIN }, { ...merged, origin: 'null' },
      { ...merged, origin: second }, { 'x-forwarded-host': gateway, 'x-od-public-origin': MERGED_ORIGIN },
    ];
    for (const headers of invalid) {
      const res = await app.request('/studio/', { headers });
      assert.ok([200, 403].includes(res.status));
      assert.doesNotMatch(await res.text(), /data-embedded-auth="1"/);
      assert.doesNotMatch(res.headers.get('content-security-policy') ?? '', /challenges.cloudflare.com/);
      const denied = await post('/studio/', { origin: MERGED_ORIGIN, ...headers });
      assert.ok([403, 404].includes(denied.status));
      assert.equal(denied.headers.has('set-cookie'), false);
    }
    assert.equal((await post('/studio/', merged)).status, 403);
    assert.equal((await post('/', { ...legacy, origin: PUBLIC_ORIGIN })).status, 403);
    assert.deepEqual(requests, []);
    const allowed = await post('/studio/', { ...merged, origin: MERGED_ORIGIN });
    assert.equal(allowed.status, 200);
    assert.match(allowed.headers.get('set-cookie')!, /Path=\/studio\/auth/);
    assert.deepEqual(requests, [MERGED_ORIGIN]);
    const direct = createMergedSiteTestApp(root, { ...sites, STUDIO_CSP_ENFORCE_ORIGIN: PUBLIC_ORIGIN });
    assert.equal((await post('/studio/', { ...merged, origin: MERGED_ORIGIN }, direct)).status, 403);
    assert.equal((await post('/', { ...legacy, origin: PUBLIC_ORIGIN }, direct)).status, 200);
    assert.deepEqual(requests, [MERGED_ORIGIN, PUBLIC_ORIGIN]);
  });

  it('keeps explicit One Tap on the selected site without changing background challenges', async t => {
    const origins: string[] = [];
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      assert.ok(request.url.endsWith('/one-tap/challenge'));
      origins.push((await request.json()).expectedOrigin);
      return Response.json({
        challengeId: 'fixture-' + origins.length, nonce: 'fixture-nonce', clientId: 'fixture-client',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      });
    });
    const app = createMergedSiteTestApp(root, {
      ...env, ...login, STUDIO_CSP_ENFORCE_ORIGIN: MERGED_ORIGIN,
      OPENDESIGN_ONE_TAP_INTERNAL_URL: 'https://idp.example.test', OPENDESIGN_ONE_TAP_INTERNAL_TOKEN: 'a'.repeat(32),
    });
    const challenge = (prefix: string, headers: Record<string, string>, explicit: boolean) =>
      app.request(prefix + '/auth/one-tap/challenge', {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.1' },
        body: JSON.stringify({ explicit }),
      });
    const old = { ...legacy, origin: PUBLIC_ORIGIN };
    assert.equal((await challenge('', old, true)).status, 409);
    assert.equal((await challenge('/studio', { ...merged, origin: PUBLIC_ORIGIN }, true)).status, 409);
    assert.deepEqual(origins, []);
    assert.equal((await challenge('', old, false)).status, 200);
    assert.equal((await challenge('/studio', { ...merged, origin: MERGED_ORIGIN }, true)).status, 200);
    assert.deepEqual(origins, [PUBLIC_ORIGIN, MERGED_ORIGIN]);
  });

  it('keeps legacy interactive and silent OIDC sign-in on the hosted path', async () => {
    const before = createMergedSiteTestApp(root, env);
    const scoped = { ...env, STUDIO_CSP_ENFORCE_ORIGIN: MERGED_ORIGIN };
    for (const after of [createMergedSiteTestApp(root, scoped), createMergedSiteTestApp(root, { ...scoped, ...login })]) {
      for (const silent of [false, true]) {
        const path = '/auth/login?returnTo=%2Fagent' + (silent ? '&prompt=none' : '');
        const headers = { ...legacy, cookie: 'om_embedded_attempt=stale' };
        const baseline = await before.request(path, { headers });
        const res = await after.request(path, { headers });
        assert.equal(res.status, 302);
        assert.equal(res.headers.get('location'), baseline.headers.get('location'));
        const url = new URL(res.headers.get('location')!);
        assert.equal(url.origin, 'https://idp.example.test');
        assert.equal(url.searchParams.get('prompt'), silent ? 'none' : null);
        assert.equal(url.searchParams.has('redirect_uri'), false);
        const cookies = res.headers.getSetCookie();
        assert.ok(cookies.some(value => value.startsWith(silent ? 'om_oidc_silent_' : 'om_oidc_tx=')));
        assert.ok(cookies.every(value => !value.includes('/studio')));
      }
    }
  });

  it('separates identical bytes by login capability and public origin', async () => {
    const tag = async (publicOrigin: string, embeddedAuth: boolean) => (await encodeHtmlResponsePayload(
      Buffer.from('same'), 'identity', { publicOrigin, embeddedAuth, documentSecurityHeaders: {} },
    )).etag;
    const hosted = await tag(PUBLIC_ORIGIN, false);
    assert.notEqual(hosted, await tag(PUBLIC_ORIGIN, true));
    assert.notEqual(hosted, await tag(MERGED_ORIGIN, false));
  });
});
