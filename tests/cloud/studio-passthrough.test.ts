import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { once } from 'node:events';
import { serve } from '@hono/node-server';
import { it } from 'node:test';
import { Hono } from 'hono';
import { apiPath, assetPath, fromPublic, toPublic } from '../../shared/public-base.ts';
import { publicBillingReturn } from '../../src/auth/merged-site-auth.ts';
import { legacyHandoffReturnTo } from '../../src/auth/legacy-host-handoff.ts';
import { installMergedSite } from '../../src/entrypoints/merged-site-middleware.ts';
import { parseConfig } from '../../src/infra/config.ts';
import { configuredMergedSiteBase } from '../../src/infra/merged-site.ts';
import {
  MERGED_ORIGIN, MERGED_SITE_BASE_ENV, SNAPSHOT_REQUESTS, captureResponse,
  createMergedSiteTestApp, createMergedSiteTestRuntime,
} from './merged-site-harness.ts';

const env = { APP_MERGED_SITE_ORIGIN: MERGED_ORIGIN, APP_MERGED_SITE_PASSTHROUGH: 'true' };
const headers = { 'x-od-public-origin': MERGED_ORIGIN };
const config = parseConfig({ ...MERGED_SITE_BASE_ENV, ...env });

it('shares one prefix without treating API and asset paths as handoff destinations', () => {
  const base = configuredMergedSiteBase(config)!;
  for (const path of ['/motion', '/studios/game?game=a', '/editor/p1', '/settings/subscription']) {
    assert.equal(fromPublic(toPublic(path, base), base), path);
    assert.equal(legacyHandoffReturnTo('/studio' + path, base), '/studio' + path);
  }
  for (const path of ['/api/x', '/cloud-api/x', '/motion-api/x', '/auth/login', '/editor-assets/a.js']) {
    assert.equal(apiPath(path, base), '/studio' + path);
    assert.equal(legacyHandoffReturnTo('/studio' + path, base), null);
  }
  assert.equal(assetPath('/editor-assets/locales/en.hash.js', base), '/studio/editor-assets/locales/en.hash.js');
});

it('dispatches only trusted requests and preserves query and body', async () => {
  const app = new Hono();
  installMergedSite(app, config);
  app.post('/api/echo', async c => c.text(c.req.path + '?' + c.req.query('id') + ':' + await c.req.text()));
  const post = { method: 'POST', headers, body: 'data' };
  assert.equal(await (await app.request('/studio/api/echo?id=42', post)).text(), '/api/echo?42:data');
  assert.equal((await app.request('/studio/api/echo', { ...post, headers: {} })).status, 404);
  assert.equal((await app.request('/studioX/api/echo', post)).status, 404);
  assert.equal((await app.request('/studio//api/echo', post)).status, 400);
});

it('serves Studio, Motion, assets and OIDC on one prefix and keeps legacy response bytes', async t => {
  const root = await createMergedSiteTestRuntime();
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = createMergedSiteTestApp(root, env);
  const legacy = createMergedSiteTestApp(root);
  for (const req of SNAPSHOT_REQUESTS) {
    const actual = await captureResponse(app, req, {});
    const expected = await captureResponse(legacy, req, {});
    assert.equal(actual.body, expected.body, req.name);
    assert.equal(actual.status, expected.status, req.name);
    assert.deepEqual(actual.setCookie, expected.setCookie, req.name);
    assert.equal(actual.location, expected.location, req.name);
    t.diagnostic(`legacy ${req.path} ${actual.status} identical body, cookies and location`);
  }
  for (const path of ['/studio', '/studio/', '/studio/motion', '/studio/studios/game', '/studio/editor/p1']) {
    const res = await app.request(path, { headers });
    t.diagnostic(`GET ${path} ${res.status}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /od-disable-draft-carry/);
    assert.match(html, /data-api="\/studio" data-auth="\/studio" data-assets="\/studio"/);
    assert.match(html, /\/studio\/editor-assets\/index-fixture.js/);
  }
  const start = await app.request('/studio/auth/legacy-handoff/start?returnTo=%2Fstudio%2Fmotion', {
    headers: { ...headers, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
  });
  const target = new URL(start.headers.get('location')!);
  assert.equal(target.pathname, '/auth/legacy-handoff');
  assert.equal(target.searchParams.get('returnTo'), '/studio/motion');
  assert.match(start.headers.get('set-cookie')!, /Path=\/studio\/auth\/legacy-handoff/);
  t.diagnostic(`GET /studio/auth/legacy-handoff/start (document navigation) ${start.status} to legacy host`);
  const asset = await app.request('/studio/editor-assets/index-fixture.js', { headers });
  assert.equal(await asset.text(), 'console.log("fixture");');
  const login = await app.request('/studio/auth/login?returnTo=%2Fstudio%2Fmotion', { headers });
  const location = new URL(login.headers.get('location')!);
  assert.equal(location.searchParams.get('redirect_uri'), MERGED_ORIGIN + '/studio/auth/callback');
  assert.equal(location.searchParams.get('return'), '/motion');
  assert.match(login.headers.get('set-cookie')!, /Path=\/studio/);
  t.diagnostic(`GET /studio/auth/login ${login.status} callback ${location.searchParams.get('redirect_uri')}`);
});

it('signs the public billing destination and measures its full length', () => {
  const req = new Request('https://app.example.test/auth/upgrade-handoff', { headers });
  for (const path of ['/motion', '/studios/game', '/studios/game/play/a', '/editor/b']) {
    assert.equal(publicBillingReturn(config, req, '/studio' + path + '?task=t&token=x'),
      MERGED_ORIGIN + '/studio' + path + '?task=t&billingReturn=1');
  }
  const max = 512 - (MERGED_ORIGIN + '/studio/game/?billingReturn=1').length;
  assert.equal(publicBillingReturn(config, req, '/game/' + 'a'.repeat(max))?.length, 512);
  assert.equal(publicBillingReturn(config, req, '/game/' + 'a'.repeat(max + 1)),
    MERGED_ORIGIN + '/studio/settings/subscription?billingReturn=1');
});

it('accepts lazy requests from the Node HTTP adapter', async t => {
  const app = new Hono();
  installMergedSite(app, config);
  app.post('/api/echo', async c => c.text(await c.req.text()));
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const response = await fetch(`http://127.0.0.1:${address.port}/studio/api/echo`, {
    headers, method: 'POST', body: 'payload',
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'payload');
});
