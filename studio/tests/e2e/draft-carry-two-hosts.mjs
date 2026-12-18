// Two-host acceptance for the merged-site draft carry, in real Chromium against the real built Studio.
//
// Start a local cloud backend that serves `studio/build` with the merged-site switch on, for example:
//   APP_PUBLIC_ORIGIN=http://old.localhost:4191 APP_MERGED_SITE_ORIGIN=http://new.localhost:4192 TRUST_PROXY_HOPS=1 \
//   APP_COMMIT=e2e0001 AUTH_MODE=dev PORT=4190 node --experimental-strip-types src/entrypoints/api.ts
// then run with the same local test database and dev configuration as the backend:
//   node studio/tests/e2e/draft-carry-two-hosts.mjs [--backend http://127.0.0.1:4190] [--out <screenshot dir>]
//
// The script starts two local hosts in front of that backend:
// - old.localhost:4191 passes every request through, except `/auth/legacy-handoff`, which serves the
//   production handoff page with the draft and product collectors, then a same-tab
//   jump to the merged host's complete URL with `#og_carry`.
// - new.localhost:4192 plays the merged host gateway: it strips the `/studio` page, API, auth and asset prefixes and
//   sets `x-od-public-origin`, so the backend injects the `od-public-base` meta. The `start` and `complete` handoff
//   routes are stand-ins for the A path (302s without session work); the browser keeps the fragment across the 302.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { renderLegacyHandoffPage } from '../../../src/auth/legacy-host-handoff.ts';
import { createBrowserSession } from '../../../src/auth/session.ts';
import { createPgAuthStore } from '../../../src/auth/store.ts';
import { parseConfig } from '../../../src/infra/config.ts';
import { createDbHandle } from '../../../src/db/client.ts';
import { ACCOUNT_SCOPE_STORAGE_KEY, STUDIO_PRODUCTS_STORAGE_KEY, studioProductsApiPath } from '../../../shared/studio-products.ts';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const BACKEND = new URL(arg('--backend', 'http://127.0.0.1:4190'));
const OUT = arg('--out', join(tmpdir(), 'draft-carry-e2e'));
const OLD_PORT = 4191;
const NEW_PORT = 4192;
const OLD_ORIGIN = `http://old.localhost:${OLD_PORT}`;
const NEW_ORIGIN = `http://new.localhost:${NEW_PORT}`;
const AUTH_PREFIX = '/studio/_api/game';
mkdirSync(OUT, { recursive: true });

const PENDING = 'openmotion.auth.pending-draft.v1';
const GUEST = 'om:sa-guest-send-draft';
const STUDIO = 'openmotion.studio.drafts.v1';
const HOME = 'motion.home.draft.v1';
const CONVERSATION = 'motion.conversation.draft.v1:3f0c9a52-7b1e-4c55-9d1a-2a6e8f3b4c10';
const CARRIED = [PENDING, GUEST, STUDIO, HOME, CONVERSATION];

function forward(req, res, path, extraHeaders = {}) {
  const headers = { ...req.headers, ...extraHeaders, host: BACKEND.host };
  const upstream = http.request({ hostname: BACKEND.hostname, port: BACKEND.port, method: req.method, path, headers }, response => {
    res.writeHead(response.statusCode ?? 502, response.headers);
    response.pipe(res);
  });
  upstream.on('error', error => { res.writeHead(502); res.end(String(error)); });
  req.pipe(upstream);
}

const oldHost = http.createServer(async (req, res) => {
  const url = new URL(req.url, OLD_ORIGIN);
  if (url.pathname === '/auth/legacy-handoff') {
    if (req.method !== 'GET' || req.headers['sec-fetch-dest'] !== 'document') { res.writeHead(400); res.end(); return; }
    const returnTo = url.searchParams.get('returnTo') ?? '/studio/';
    const page = renderLegacyHandoffPage(`${NEW_ORIGIN}${AUTH_PREFIX}/auth/legacy-handoff/complete?code=stub&returnTo=${encodeURIComponent(returnTo)}`);
    res.writeHead(200, Object.fromEntries(page.headers));
    res.end(await page.text());
    return;
  }
  forward(req, res, req.url);
});

let buildSegment = '';
const newHost = http.createServer((req, res) => {
  const url = new URL(req.url, NEW_ORIGIN);
  const path = url.pathname;
  if (path === `${AUTH_PREFIX}/auth/legacy-handoff/start`) {
    const returnTo = url.searchParams.get('returnTo') ?? '/studio/';
    res.writeHead(302, { location: `${OLD_ORIGIN}/auth/legacy-handoff?sh=stub&returnTo=${encodeURIComponent(returnTo)}` });
    res.end();
    return;
  }
  if (path === `${AUTH_PREFIX}/auth/legacy-handoff/complete`) {
    const returnTo = url.searchParams.get('returnTo') ?? '/studio/';
    assert.ok(returnTo.startsWith('/studio/'), 'returnTo stays under /studio/');
    res.writeHead(302, { location: returnTo, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    res.end();
    return;
  }
  const strip = [
    '/studio/_api/site',
    AUTH_PREFIX,
    ...(buildSegment ? [`/studio-assets/game/${buildSegment}`] : []),
    '/studio',
  ].find(prefix => path === prefix || path.startsWith(`${prefix}/`));
  // The document's own build references stay unprefixed until the document rewrite from #1233 is in this stack.
  if (!strip && /^\/(?:editor-assets|guide-assets|design-system)\//.test(path)) { forward(req, res, req.url); return; }
  if (!strip) { res.writeHead(404); res.end(); return; }
  forward(req, res, (path.slice(strip.length) || '/') + url.search, {
    'x-od-public-origin': NEW_ORIGIN,
    'x-forwarded-host': `new.localhost:${NEW_PORT}`,
    'x-forwarded-proto': 'http',
  });
});

await new Promise(resolve => oldHost.listen(OLD_PORT, '127.0.0.1', resolve));
await new Promise(resolve => newHost.listen(NEW_PORT, '127.0.0.1', resolve));

/** Storage access through the DevTools protocol, so the harness never touches page storage APIs itself. */
async function storageProbe(context, page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('DOMStorage.enable');
  const id = (origin, isLocalStorage) => ({ securityOrigin: origin, isLocalStorage });
  return {
    async read(origin) {
      const out = {};
      for (const isLocal of [false, true]) {
        const { entries } = await cdp.send('DOMStorage.getDOMStorageItems', { storageId: id(origin, isLocal) });
        for (const [key, value] of entries) if (CARRIED.includes(key) || key === ACCOUNT_SCOPE_STORAGE_KEY) out[key] = value;
      }
      return out;
    },
    async write(origin, isLocal, key, value) {
      await cdp.send('DOMStorage.setDOMStorageItem', { storageId: id(origin, isLocal), key, value });
    },
  };
}

async function until(check, message, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out: ${message}`);
}

function getText(url, headers) {
  return new Promise((resolve, reject) => {
    http.get(url, { headers }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve(body));
    }).on('error', reject);
  });
}

function base64url(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/** A fixed inspector panel naming the storage key a screenshot proves, drawn over the real page. */
async function screenshotWithInspector(page, file, title, lines) {
  await page.evaluate(({ title, lines }) => {
    document.getElementById('e2e-carry-inspector')?.remove();
    const panel = document.createElement('pre');
    panel.id = 'e2e-carry-inspector';
    panel.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;max-width:560px;margin:0;padding:10px 12px;'
      + 'font:12px/1.45 ui-monospace,monospace;white-space:pre-wrap;word-break:break-all;background:#fff;color:#111;border:2px solid #e11d48;border-radius:8px';
    panel.textContent = [`[e2e inspector] ${location.origin}${location.pathname}${location.search}${location.hash}`, title, ...lines].join('\n');
    document.body.appendChild(panel);
  }, { title, lines });
  await page.screenshot({ path: join(OUT, file) });
  await page.evaluate(() => document.getElementById('e2e-carry-inspector')?.remove());
}

const browser = await chromium.launch();
const failures = [];
try {
  const meta = await getText(new URL('/explore', BACKEND), { 'x-od-public-origin': NEW_ORIGIN });
  buildSegment = /data-assets="\/studio-assets\/game\/([^"]+)"/.exec(meta)?.[1] ?? '';
  assert.ok(buildSegment, 'backend serves the od-public-base meta for the merged host (APP_MERGED_SITE_ORIGIN set)');

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const storage = await storageProbe(context, page);

  // 1. Original host: fill drafts.
  await page.goto(`${OLD_ORIGIN}/agent`, { waitUntil: 'networkidle' });
  await page.getByText('Image', { exact: true }).first().click();
  await page.waitForURL(url => url.pathname !== '/agent');
  await page.waitForLoadState('networkidle');
  const imagePath = new URL(page.url()).pathname;
  const imagePrompt = 'Neon koi fish swimming through a rainy Tokyo alley, cinematic';
  const prompt = page.locator('textarea:visible').first();
  await prompt.click();
  await prompt.fill(imagePrompt);
  await until(async () => (await storage.read(OLD_ORIGIN))[STUDIO]?.includes('Neon koi'), 'Image composer saves its draft');
  await screenshotWithInspector(page, '01-old-host-image-draft.png', `typed in the Image composer -> ${STUDIO}`, [(await storage.read(OLD_ORIGIN))[STUDIO]]);

  // Guest-only and unmounted surfaces are written exactly as their owners write them (dev auth is always signed in).
  const now = Date.now();
  await storage.write(OLD_ORIGIN, false, GUEST, JSON.stringify({ text: 'Make a cozy pixel-art farming game with a talking cat', example: false, gameTemplate: null, modeId: null, returnTo: '/agent', savedAt: now }));
  await storage.write(OLD_ORIGIN, false, PENDING, JSON.stringify({ returnTo: '/agent', action: 'create_brief', idempotencyKey: 'e2e-idem-1', instruction: 'Product launch film for a ceramic mug', homeDraftSnapshot: 'A 30-second teaser for a ceramic mug', savedAt: now }));
  await storage.write(OLD_ORIGIN, true, HOME, 'A 30-second teaser for a ceramic mug');
  await storage.write(OLD_ORIGIN, true, CONVERSATION, 'Slow the intro down and add warm captions');
  const product = { id: randomUUID(), name: 'Ceramic mug', images: [], description: 'Blue glaze', url: '', createdAt: now };
  await storage.write(OLD_ORIGIN, true, STUDIO_PRODUCTS_STORAGE_KEY, JSON.stringify([product]));
  const before = await storage.read(OLD_ORIGIN);
  assert.ok(before[ACCOUNT_SCOPE_STORAGE_KEY], 'the old host has a signed-in account scope');
  for (const key of CARRIED) assert.ok(before[key], `original host has ${key}`);
  await screenshotWithInspector(page, '02-old-host-all-drafts.png', 'original host storage before the handoff', CARRIED.map(key => `${key} = ${before[key].slice(0, 140)}`));

  // 2. The tab opens the merged host and its silent sign-in misses. Before the full-page jump to `start`, the fallback
  //    (`startSilentSignInPageFallback` in odSilentSignIn.ts) calls `expectDraftCarry()`; local dev auth is always
  //    signed in, so the e2e writes the same marker into this tab's sessionStorage instead.
  await page.goto(`${NEW_ORIGIN}/studio/agent`, { waitUntil: 'networkidle' });
  const libraryUrl = `${NEW_ORIGIN}/studio/_api/site${studioProductsApiPath()}`;
  const hasProduct = async () => {
    const response = await context.request.get(libraryUrl);
    assert.equal(response.status(), 200);
    return (await response.json()).products.some(item => item.id === product.id && item.name === product.name);
  };
  assert.equal(await hasProduct(), false, 'the browser-only product is absent before handoff');
  await storage.write(NEW_ORIGIN, false, 'og:draft-carry-expected', String(Date.now()));
  await page.goto(`${NEW_ORIGIN}${AUTH_PREFIX}/auth/legacy-handoff/start?returnTo=${encodeURIComponent('/studio/agent')}`);
  await page.waitForURL(url => url.origin === NEW_ORIGIN && url.pathname === '/studio/agent');
  await page.waitForLoadState('networkidle');

  // 3. Merged host: drafts are back, the fragment is gone.
  const landed = new URL(page.url());
  assert.equal(landed.hash, '', 'og_carry fragment cleared');
  assert.ok(await page.locator('meta[name="od-public-base"]').count(), 'merged host document carries the public base');
  const after = await storage.read(NEW_ORIGIN);
  for (const key of [PENDING, STUDIO, HOME, CONVERSATION]) assert.ok(after[key], `merged host has ${key}`);
  assert.equal(after[HOME], before[HOME]);
  assert.equal(after[CONVERSATION], before[CONVERSATION]);
  assert.deepEqual(JSON.parse(after[STUDIO]), JSON.parse(before[STUDIO]));
  const pending = JSON.parse(after[PENDING]);
  assert.equal(pending.idempotencyKey, 'e2e-idem-1');
  assert.equal(pending.returnTo, '/agent');
  assert.equal(pending.savedAt, now);
  const recovered = await page.evaluate(() => document.body.innerText.includes('cozy pixel-art farming game')
    || [...document.querySelectorAll('textarea,[contenteditable=true]')].some(node => (node.value ?? node.textContent ?? '').includes('cozy pixel-art farming game')));
  assert.ok(recovered, 'Game Studio guest draft restored into the composer on the merged host');
  await screenshotWithInspector(page, '03-new-host-guest-send-draft.png', `${GUEST}: restored into the composer (consumed by ConversationStream)`, [`fragment after boot: "${landed.hash}"`]);
  await screenshotWithInspector(page, '04-new-host-pending-draft.png', `${PENDING} on the merged host`, [after[PENDING], 'readAuthPendingDraft/matchesAuthReturnPath: see unit test; returnTo is internal "/agent" and resolves against this origin']);
  await screenshotWithInspector(page, '05-new-host-home-and-conversation.png', 'plain-text drafts on the merged host (their composers are not mounted on these routes)', [`${HOME} = ${after[HOME]}`, `${CONVERSATION} = ${after[CONVERSATION]}`]);

  await page.goto(`${NEW_ORIGIN}/studio${imagePath}`, { waitUntil: 'networkidle' });
  const restoredPrompt = await page.locator('textarea:visible').first().inputValue();
  assert.equal(restoredPrompt, imagePrompt, 'Image composer prompt restored on the merged host');
  await screenshotWithInspector(page, '06-new-host-image-draft.png', `${STUDIO}: Image composer prompt restored`, [`prompt = ${restoredPrompt}`]);

  // Query the real library through the gateway, then switch the browser to a different database-backed session.
  await until(hasProduct, 'carried product is stored in the merged library');
  const { DATABASE_URL: connectionString, AUTH_MODE } = parseConfig();
  assert.equal(AUTH_MODE, 'dev');
  assert.ok(connectionString && ['localhost', '127.0.0.1'].includes(new URL(connectionString).hostname), 'use a local test database');
  const handle = createDbHandle({ connectionString });
  try {
    const store = createPgAuthStore(handle.db);
    const other = await store.upsertOidcUserAndWorkspace({ oidcSub: 'handoff-other', displayName: 'Other owner' });
    const session = await createBrowserSession(store, { userId: other.user.id, workspaceId: other.workspace.id, ttlSec: 60 });
    await context.addCookies([{ name: 'om_session', value: session.token, url: NEW_ORIGIN, httpOnly: true }]);
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal((await storage.read(NEW_ORIGIN))[ACCOUNT_SCOPE_STORAGE_KEY], `${other.user.id}:${other.workspace.id}`);
    assert.equal(await hasProduct(), false, 'a different account cannot see the imported product');
    await context.clearCookies({ name: 'om_session' });
    assert.equal(await hasProduct(), true, 'the original owner still has the product');
    const cleanup = await context.request.delete(`${libraryUrl}/${product.id}`, { headers: { Origin: NEW_ORIGIN } });
    assert.equal(cleanup.status(), 204);
  } finally {
    await handle.pool.end();
  }

  // 4. A crafted carry link in a tab that did not start a handoff is discarded.
  const crafted = base64url({ v: 1, drafts: { [HOME]: 'planted by a link' } });
  const craftedContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const craftedPage = await craftedContext.newPage();
  const craftedStorage = await storageProbe(craftedContext, craftedPage);
  await craftedPage.goto(`${NEW_ORIGIN}/studio/agent#og_carry=${crafted}`, { waitUntil: 'networkidle' });
  assert.equal(new URL(craftedPage.url()).hash, '', 'crafted fragment cleared');
  assert.equal((await craftedStorage.read(NEW_ORIGIN))[HOME], undefined, 'crafted carry not written');
  await screenshotWithInspector(craftedPage, '08-crafted-link-discarded.png', 'crafted #og_carry link without a started handoff: discarded and cleared', [`${HOME} = null`]);
  await craftedContext.close();

  // 5. Default off: the same fragment on a host without the public base meta is left alone.
  const offContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const off = await offContext.newPage();
  const offStorage = await storageProbe(offContext, off);
  const fragment = base64url({ v: 1, drafts: { [HOME]: 'default-off probe' } });
  await off.goto(`${OLD_ORIGIN}/agent#og_carry=${fragment}`, { waitUntil: 'networkidle' });
  assert.equal(await off.locator('meta[name="od-public-base"]').count(), 0);
  assert.equal(new URL(off.url()).hash, `#og_carry=${fragment}`, 'default off: fragment untouched');
  assert.equal((await offStorage.read(OLD_ORIGIN))[HOME], undefined, 'default off: nothing written');
  await screenshotWithInspector(off, '07-default-off-untouched.png', 'original host without the public base meta: fragment and storage untouched', [`${HOME} = null`]);
  await offContext.close();
  console.log(`PASS draft carry two-host e2e; screenshots in ${OUT}`);
} catch (error) {
  failures.push(error);
  console.error(error);
} finally {
  await browser.close();
  oldHost.close();
  newHost.close();
}
process.exit(failures.length ? 1 : 0);
