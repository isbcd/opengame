import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { it } from 'node:test';
import { parseConfig } from '../../src/infra/config.ts';
import { createMergedSiteTestApp, createMergedSiteTestRuntime, MERGED_ORIGIN, MERGED_SITE_BASE_ENV, PUBLIC_ORIGIN } from './merged-site-harness.ts';

const other = 'https://second.example.test';
const api = 'https://idp.example.test';
const host = 'gateway.example.test';
const settings = {
  APP_MERGED_SITE_ORIGIN: [other, MERGED_ORIGIN].join(','), APP_MERGED_SITE_GATEWAY_HOST: host,
  APP_MERGED_SITE_PASSTHROUGH: 'true', TRUST_PROXY_HOPS: '1', PREVIEW_PUBLIC_ORIGIN: 'https://preview.example.test',
  STUDIO_CSP_ENFORCE_ORIGIN: MERGED_ORIGIN, OPENDESIGN_API_URL: api,
};
const enabled = { ...settings, STUDIO_HOSTED_POPUP_ORIGIN: MERGED_ORIGIN };
const merged = { host, 'x-od-public-origin': MERGED_ORIGIN };

it('requires a single registered HTTPS passthrough site with enforced CSP and its trusted public issuer', () => {
  const parse = (overrides: NodeJS.ProcessEnv) => parseConfig({ ...MERGED_SITE_BASE_ENV, ...enabled, ...overrides });
  for (const patch of [
    { STUDIO_CSP_ENFORCE_ORIGIN: undefined }, { STUDIO_CSP_ENFORCE_ORIGIN: other },
    { STUDIO_HOSTED_POPUP_ORIGIN: PUBLIC_ORIGIN }, { STUDIO_HOSTED_POPUP_ORIGIN: other + ',' + MERGED_ORIGIN },
    { STUDIO_HOSTED_POPUP_ORIGIN: 'https://unknown.example.test' }, { AUTH_MODE: 'dev' },
    { APP_MERGED_SITE_PASSTHROUGH: 'false' }, { TRUST_PROXY_HOPS: '0' },
    { AMR_EMBEDDED_AUTH_ENABLED: 'true' },
  ]) assert.throws(() => parse(patch), /INVALID_CONFIG/);
  assert.equal(parse({}).AMR_EMBEDDED_AUTH_ENABLED, false);
  assert.equal(parse({ STUDIO_CSP_ENFORCE_ORIGIN: undefined, STUDIO_CSP_ENFORCE: 'true' }).STUDIO_HOSTED_POPUP_ORIGIN, MERGED_ORIGIN);
  assert.equal(parse({ STUDIO_HOSTED_POPUP_ORIGIN: undefined }).STUDIO_HOSTED_POPUP_ORIGIN, undefined);
});

it('keeps hosted navigation when the explicit API is missing, insecure or outside the issuer allowlist', async t => {
  const root = await createMergedSiteTestRuntime();
  t.after(() => rm(root, { recursive: true, force: true }));
  const defaultIssuer = parseConfig(MERGED_SITE_BASE_ENV).OPENDESIGN_API_URL;
  for (const address of [undefined, api + '/path', 'http://idp.example.test', other, 'https://wrong.example.test']) {
    const app = createMergedSiteTestApp(root, {
      ...enabled, OPENDESIGN_API_URL: address, ...(!address && { OIDC_ISSUER: defaultIssuer }),
    });
    const response = await app.request('/studio/agent', { headers: merged });
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /data-hosted-popup-/);
    assert.doesNotMatch(response.headers.get('content-security-policy') ?? '', /challenges\.cloudflare\.com/);
  }
});

it('grants the challenge only on the selected top-level Studio document and partitions 304s', async t => {
  const root = await createMergedSiteTestRuntime();
  t.after(() => rm(root, { recursive: true, force: true }));
  const before = createMergedSiteTestApp(root, settings);
  const app = createMergedSiteTestApp(root, enabled);
  for (const [path, headers, direct] of [
    ['/studio/agent', merged, true], ['/studio/motion', merged, true], ['/studio/', merged, true],
    ['/studio/agent?embed=1', merged, false], ['/studio/motion?preview=1', merged, false],
    ['/studio/game/', merged, true], ['/studio/game/?game=sample', merged, false],
    ['/studio/studios/unknown', merged, false], ['/studio/agent?share=1', merged, false],
    ['/studio/agent?work=sample', merged, false], ['/studio/agent?page=play', merged, false],
    ['/studio/agent?hostChrome=1', merged, false], ['/studio/agent?embed=0', merged, false],
    ['/studio/404', merged, false], ['/studio/no-such-page', merged, false],
    ['/studio/games/example/play', merged, false], ['/studio/preview/example', merged, false],
    ['/studio/agent', { ...merged, 'x-od-public-origin': other }, false],
    ['/agent', { host: new URL(PUBLIC_ORIGIN).host }, false],
    ['/agent', { host: new URL(PUBLIC_ORIGIN).host, 'x-forwarded-host': host, 'x-od-public-origin': MERGED_ORIGIN }, false],
  ] as const) {
    const old = await before.request(path, { headers });
    const res = await app.request(path, { headers });
    const body = await res.text();
    assert.equal(res.status, old.status, path);
    assert.equal(body.includes(`data-hosted-popup-origin="${api}"`), direct, path);
    assert.equal(body.includes(`data-hosted-popup-issuer="${api}"`), direct, path);
    assert.doesNotMatch(body, /data-embedded-auth="1"/);
    const policy = res.headers.get('content-security-policy') ?? '';
    const challenge = 'https://challenges.cloudflare.com';
    const changes = policy.split('; ').filter(value => value.includes(challenge)).map(value => value.split(' ')[0]);
    assert.deepEqual(changes, direct ? ['script-src', 'frame-src'] : [], path);
    const previous = old.headers.get('content-security-policy') ?? '';
    const beacon = ' https://static.cloudflareinsights.com/beacon.min.js';
    if (direct) {
      assert.ok(previous.includes(beacon + ' ') && previous.includes(beacon + '/'), path);
      assert.equal(policy.includes('static.cloudflareinsights.com'), false, path);
    }
    const expected = direct ? previous.replace(beacon + '/', '').replace(beacon, '') : previous;
    assert.equal(policy.replaceAll(' ' + challenge, ''), expected, path);
    assert.equal(res.headers.get('content-security-policy-report-only'), old.headers.get('content-security-policy-report-only'));
    if (!direct) {
      assert.equal(body, await old.text());
      assert.equal(res.headers.get('etag'), old.headers.get('etag'));
      continue;
    }
    const tag = res.headers.get('etag')!;
    const recheck = { headers: { ...headers, 'if-none-match': tag } };
    const cached = await app.request(path, recheck);
    assert.equal(cached.status, 304);
    assert.equal(cached.headers.get('content-security-policy'), policy);
    assert.equal((await before.request(path, recheck)).status, 200);
    assert.equal((await app.request(path, { headers: { ...headers, 'if-none-match': old.headers.get('etag')! } })).status, 200);
    assert.equal((await app.request(path, { headers: { ...recheck.headers, 'x-od-public-origin': other } })).status, 200);
  }
});
