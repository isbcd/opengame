import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { parseConfig } from '../../src/infra/config.ts';
import {
  MERGED_SITE_ORIGIN_HEADER,
  injectMergedSiteMeta,
  resolveMergedSiteBase,
  validateMergedSiteConfig,
  type MergedSiteConfig,
} from '../../src/infra/merged-site.ts';
import {
  MERGED_ORIGIN,
  MERGED_SITE_BASE_ENV,
  PUBLIC_ORIGIN,
  SNAPSHOT_PATH,
  SNAPSHOT_REQUESTS,
  captureResponse,
  createMergedSiteTestApp,
  createMergedSiteTestRuntime,
  withoutServerProductLibraryMeta,
} from './merged-site-harness.ts';

const ENABLED = { APP_MERGED_SITE_ORIGIN: MERGED_ORIGIN, APP_COMMIT: 'abcdef0123' };
const EXPECTED_META = '<meta name="od-public-base" content="/studio" data-origin="https://site.example.test"' +
  ' data-api="/studio/_api/site" data-auth="/studio/_api/game" data-assets="/studio-assets/game/abcdef0">';
const fromMergedHost = (headers: Record<string, string> = {}) =>
  new Request('http://internal.test/', { headers: { [MERGED_SITE_ORIGIN_HEADER]: MERGED_ORIGIN, ...headers } });

function mergedConfig(overrides: Partial<MergedSiteConfig> = {}): MergedSiteConfig {
  return {
    APP_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
    APP_COMMIT: 'abcdef0',
    TRUST_PROXY_HOPS: 1,
    APP_MERGED_SITE_ORIGIN: MERGED_ORIGIN,
    APP_MERGED_SITE_PAGE_PREFIX: '/studio',
    APP_MERGED_SITE_API_PREFIX: '/studio/_api/site',
    APP_MERGED_SITE_AUTH_PREFIX: '/studio/_api/game',
    APP_MERGED_SITE_ASSET_PREFIX: '/studio-assets/game',
    APP_MERGED_SITE_SESSION_PATH: '/studio',
    ...overrides,
  };
}

describe('merged-site configuration', () => {
  it('defaults every switch off with the documented prefixes', () => {
    const config = parseConfig({ ...MERGED_SITE_BASE_ENV });
    assert.equal(config.APP_MERGED_SITE_ORIGIN, undefined);
    assert.equal(config.APP_MERGED_SITE_PAGE_PREFIX, '/studio');
    assert.equal(config.APP_MERGED_SITE_API_PREFIX, '/studio/_api/site');
    assert.equal(config.APP_MERGED_SITE_AUTH_PREFIX, '/studio/_api/game');
    assert.equal(config.APP_MERGED_SITE_ASSET_PREFIX, '/studio-assets/game');
    assert.equal(config.APP_MERGED_SITE_SESSION_PATH, '/studio');
    assert.equal(resolveMergedSiteBase(config, fromMergedHost()), null);
    assert.equal(parseConfig({ ...MERGED_SITE_BASE_ENV, APP_MERGED_SITE_ORIGIN: ' ' }).APP_MERGED_SITE_ORIGIN, undefined);
  });

  it('rejects unsafe values at startup', () => {
    for (const [env, message] of [
      [{ APP_MERGED_SITE_ORIGIN: 'not a url' }, /APP_MERGED_SITE_ORIGIN/],
      [{ APP_MERGED_SITE_ORIGIN: `${MERGED_ORIGIN}/studio` }, /must be an origin/],
      [{ APP_MERGED_SITE_ORIGIN: 'https://user:pass@site.example.test' }, /must be an origin/],
      [{ APP_MERGED_SITE_ORIGIN: 'ftp://site.example.test' }, /must use https/],
      [{ APP_MERGED_SITE_ORIGIN: PUBLIC_ORIGIN }, /must differ from APP_PUBLIC_ORIGIN/],
      [{ APP_MERGED_SITE_ORIGIN: MERGED_ORIGIN, TRUST_PROXY_HOPS: '0' }, /TRUST_PROXY_HOPS > 0/],
      [{ APP_MERGED_SITE_PAGE_PREFIX: 'studio' }, /APP_MERGED_SITE_PAGE_PREFIX/],
      [{ APP_MERGED_SITE_API_PREFIX: '/studio/../api' }, /APP_MERGED_SITE_API_PREFIX/],
      [{ APP_MERGED_SITE_AUTH_PREFIX: '/studio/' }, /APP_MERGED_SITE_AUTH_PREFIX/],
      [{ APP_MERGED_SITE_ASSET_PREFIX: '//cdn.example.test' }, /APP_MERGED_SITE_ASSET_PREFIX/],
      [{ APP_MERGED_SITE_SESSION_PATH: '/studio"' }, /APP_MERGED_SITE_SESSION_PATH/],
    ] as const) assert.throws(() => parseConfig({ ...MERGED_SITE_BASE_ENV, ...env }), message, JSON.stringify(env));
    assert.equal(parseConfig({ ...MERGED_SITE_BASE_ENV, APP_MERGED_SITE_ORIGIN: `${MERGED_ORIGIN}/` }).APP_MERGED_SITE_ORIGIN, `${MERGED_ORIGIN}/`);
  });

  it('requires https in production and accepts a local http proxy elsewhere', () => {
    const local = mergedConfig({ APP_MERGED_SITE_ORIGIN: 'http://127.0.0.1:8787' });
    assert.doesNotThrow(() => validateMergedSiteConfig(local, false));
    assert.throws(() => validateMergedSiteConfig(local, true), /must use https/);
    assert.doesNotThrow(() => validateMergedSiteConfig(mergedConfig(), true));
  });
});

describe('merged-host requests', () => {
  it('trust only the exact configured origin from the gateway header', () => {
    const config = mergedConfig();
    assert.deepEqual(resolveMergedSiteBase(config, fromMergedHost()), {
      origin: MERGED_ORIGIN,
      pagePrefix: '/studio',
      apiPrefix: '/studio/_api/site',
      authPrefix: '/studio/_api/game',
      assetPrefix: '/studio-assets/game/abcdef0',
    });
    assert.ok(resolveMergedSiteBase(config, fromMergedHost({ [MERGED_SITE_ORIGIN_HEADER]: ` ${MERGED_ORIGIN} ` })));
    for (const value of [`${MERGED_ORIGIN}/`, `${MERGED_ORIGIN}/studio`, 'https://SITE.example.test', `${MERGED_ORIGIN}, ${MERGED_ORIGIN}`, 'https://other.example.test', '']) {
      assert.equal(resolveMergedSiteBase(config, fromMergedHost({ [MERGED_SITE_ORIGIN_HEADER]: value })), null, value);
    }
    assert.equal(resolveMergedSiteBase(config, new Request('http://internal.test/', { headers: { 'x-forwarded-host': 'site.example.test' } })), null);
    assert.equal(resolveMergedSiteBase(mergedConfig({ TRUST_PROXY_HOPS: 0 }), fromMergedHost()), null);
    assert.equal(resolveMergedSiteBase(mergedConfig({ APP_MERGED_SITE_ORIGIN: undefined }), fromMergedHost()), null);
  });

  it('uses the configured prefixes', () => {
    const base = resolveMergedSiteBase(mergedConfig({
      APP_MERGED_SITE_PAGE_PREFIX: '/apps/studio',
      APP_MERGED_SITE_API_PREFIX: '/apps/_site',
      APP_MERGED_SITE_AUTH_PREFIX: '/apps/_auth',
      APP_MERGED_SITE_ASSET_PREFIX: '/static/studio',
      APP_COMMIT: undefined,
    }), fromMergedHost());
    assert.equal(base?.pagePrefix, '/apps/studio');
    assert.equal(base?.apiPrefix, '/apps/_site');
    assert.equal(base?.authPrefix, '/apps/_auth');
    assert.match(base?.assetPrefix ?? '', /^\/static\/studio\/[0-9a-z]+$/);
  });

  it('inserts the element literally even when a configured value contains replacement patterns', () => {
    const origin = "https://site$&$'.example.test";
    const config = mergedConfig({ APP_MERGED_SITE_ORIGIN: origin });
    const html = injectMergedSiteMeta('<head></head>', config, fromMergedHost({ [MERGED_SITE_ORIGIN_HEADER]: new URL(origin).origin }));
    assert.equal(html.match(/<\/head>/g)?.length, 1);
    assert.ok(html.includes(`data-origin="https://site$&amp;$'.example.test"`), html);
  });

  it('adds the element only to merged-host documents', () => {
    const html = '<html><head><title>x</title></head><body></body></html>';
    assert.equal(injectMergedSiteMeta(html, mergedConfig(), new Request('http://internal.test/')), html);
    assert.equal(injectMergedSiteMeta(html, mergedConfig(), fromMergedHost()), html.replace('</head>', `${EXPECTED_META}</head>`));
  });
});

describe('merged-host Studio documents', () => {
  let runtimeRoot = '';
  before(async () => { runtimeRoot = await createMergedSiteTestRuntime(); });
  after(() => rm(runtimeRoot, { recursive: true, force: true }));

  it('add only the public base element and leave cookies and redirects to later changes', async () => {
    const app = createMergedSiteTestApp(runtimeRoot, ENABLED);
    const expected = JSON.parse(await readFile(SNAPSHOT_PATH, 'utf8')) as Record<string, Awaited<ReturnType<typeof captureResponse>>>;
    let documents = 0;
    for (const request of SNAPSHOT_REQUESTS) {
      const base = expected[`${request.name} (plain)`];
      const raw = await captureResponse(app, request, { [MERGED_SITE_ORIGIN_HEADER]: MERGED_ORIGIN });
      const actual = withoutServerProductLibraryMeta(raw, base, request.name);
      assert.equal(actual.status, base.status, request.name);
      assert.deepEqual(actual.setCookie, base.setCookie, request.name);
      assert.equal(actual.location, base.location, request.name);
      if (base.headers.vary?.includes('X-Country-Code')) assert.equal(actual.headers.vary, `${base.headers.vary}, X-OD-Public-Origin`, request.name);
      const isDocument = (base.headers['content-type'] ?? '').startsWith('text/html') && request.method !== 'HEAD' && base.body.includes('</head>');
      if (!isDocument) {
        assert.equal(actual.body, base.body, request.name);
        continue;
      }
      documents += 1;
      assert.equal(actual.body.split(EXPECTED_META).length, 2, request.name);
      assert.equal(actual.body.replace(EXPECTED_META, ''), base.body, request.name);
      assert.ok(actual.body.indexOf(EXPECTED_META) < actual.body.indexOf('</head>'), request.name);
      if (base.headers.etag) assert.notEqual(raw.headers.etag, base.headers.etag, request.name);
    }
    assert.ok(documents >= 5, `checked ${documents} documents`);
  });
});
