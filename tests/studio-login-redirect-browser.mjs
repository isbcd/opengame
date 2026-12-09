// Run after build:studio with node --test tests/studio-login-redirect-browser.mjs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { PILOT_RUNTIME_ID } from '../shared/agent-runtimes.ts';

const build = new URL('../studio/build/', import.meta.url);
const prompt = 'Race gliders through a canyon.';
const agent = {
  id: 'pilot', label: 'Pilot', installed: true, auth: 'signed-in',
  models: [{ id: 'cloud-model', label: 'Cloud model', default: true }],
};
const types = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2', '.json': 'application/json' };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function assertNotBlank(cdp, phase) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  const image = Buffer.from(data, 'base64');
  const pixels = await sharp(image).removeAlpha().resize(64, 36).raw().toBuffer();
  let white = 0;
  const darkColors = new Map();
  for (let i = 0; i < pixels.length; i += 3) {
    if (pixels[i] >= 245 && pixels[i + 1] >= 245 && pixels[i + 2] >= 245) white++;
    if (pixels[i] < 48 && pixels[i + 1] < 48 && pixels[i + 2] < 48) {
      const key = [pixels[i], pixels[i + 1], pixels[i + 2]].map(v => Math.round(v / 8)).join(',');
      darkColors.set(key, (darkColors.get(key) ?? 0) + 1);
    }
  }
  const count = pixels.length / 3;
  assert.ok(white / count < 0.995, phase + ': no full-window white frame');
  assert.ok(Math.max(0, ...darkColors.values()) / count < 0.995, phase + ': no uniform dark frame');
}

async function assertLoading(cdp, selector, phase) {
  // CDP can observe the new document while its external module graph waits.
  const deadline = Date.now() + 8_000;
  let loading;
  while (!loading && Date.now() < deadline) {
    const response = await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return { width: rect.width, height: rect.height, background: getComputedStyle(el).backgroundColor };
      })()`,
      returnByValue: true,
    }).catch(() => null);
    loading = response?.result?.value;
    if (!loading) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(loading && loading.width > 1300 && loading.height > 700, phase + ': full loading surface');
  assert.notEqual(loading.background, 'rgba(0, 0, 0, 0)', phase + ': shared theme is available');
  // Let the new document's layout reach the compositor before sampling it;
  // the DOM can exist while Chrome is still showing the previous document.
  await cdp.send('Runtime.evaluate', {
    expression: 'new Promise(resolve => { requestAnimationFrame(() => requestAnimationFrame(resolve)); setTimeout(resolve, 2000); })',
    awaitPromise: true,
  });
  await assertNotBlank(cdp, phase);
}

test('Home and Game Studio use one full-page sign-in round trip and restore the draft without sending', { timeout: 120_000 }, async () => {
  const html = await readFile(new URL('index.html', build), 'utf8');
  const browser = await chromium.launch({ executablePath: process.env.HYPERFRAMES_BROWSER_PATH || (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'), headless: true });
  try {
    // Both entries and themes, with no actual identity provider or billable API.
    for (const [routePath, theme] of [['/explore', 'dark'], ['/studios/game', 'light']]) {
      const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'en-US', serviceWorkers: 'block' });
      const returnAssets = deferred();
      let signedIn = false;
      let loginRequested = false;
      let invalidLogin = false;
      const writes = [];
      let returnTo = routePath + '?od_bf_seen=1';
      let origin, idp;
      const product = createServer((req, res) => {
        void (async () => {
          const url = new URL(req.url, origin);
          const pathname = url.pathname;
          const send = (body, type = 'text/plain', status = 200) => {
            res.writeHead(status, { 'Content-Type': type });
            res.end(body);
          };
          const json = (value, status = 200) => send(JSON.stringify(value), 'application/json', status);
          const redirect = location => { res.writeHead(302, { location }); res.end(); };
          if (pathname === '/explore' || pathname === '/studios/game' || pathname === '/') {
            return send(html.replace('</head>',
              '<script>window.__OM_SOURCE_PRODUCT__="opengame"</script><meta name="openmotion-runtime" content="cloud-diskless"><meta name="openmotion-auth" content="' + (signedIn ? 'session' : 'guest') + '" data-one-tap="0"><meta name="cloud-features" content="gameStudio"></head>'), 'text/html');
          }
          if (pathname.startsWith('/editor-assets/')) {
            // The real HTTP redirect must be followed by the browser, not a
            // synthetic route handler that skips intercepted redirect targets.
            if (signedIn && /\.(js|css)$/.test(pathname)) await returnAssets.promise;
            try {
              return send(await readFile(new URL('.' + pathname, build)), types[path.extname(pathname)] || 'application/octet-stream');
            } catch { return send('', 'text/plain', 404); }
          }
          if (pathname === '/auth/login') {
            loginRequested = true;
            invalidLogin = url.searchParams.has('popup') || url.searchParams.has('popup_id') || url.searchParams.get('returnTo') !== returnTo;
            return invalidLogin ? send('Incorrect return path', 'text/plain', 400) : redirect(idp + '/login');
          }
          if (pathname === '/auth/callback') {
            signedIn = true;
            return redirect(origin + returnTo);
          }
          if (pathname === '/auth/session') return json({ authenticated: signedIn });
          if (pathname.includes('/template-catalog')) return json({ items: [], total: 0, next: null, catalogVersion: 'test' });
          if (req.method === 'POST' && /\/(?:games|super-agent\/chats)(?:\/.*)?$/.test(pathname)) {
            writes.push(pathname);
            return json({ error: 'Unexpected generation request' }, 409);
          }
          if (pathname.endsWith('/games') || pathname.includes('/games/')) return json({ games: [], items: [], counts: {}, total: 0, nextOffset: null });
          if (!signedIn) return json({ code: 'UNAUTHORIZED', errorCode: 'auth_required', sessionExpired: false, error: 'Authentication required' }, 401);
          if (pathname.endsWith('/account/summary')) return json({ authenticated: true, user: { id: 'test-user' }, activeWorkspace: { id: 'test-workspace' }, billing: { plan: 'free' } });
          if (pathname.endsWith('/settings/agents')) return json({ agents: [agent] });
          if (pathname.endsWith('/agent-runtimes')) return json({ deploymentMode: 'cloud', defaultRuntimeId: PILOT_RUNTIME_ID, localDirectAvailable: false, runtimes: [{ id: PILOT_RUNTIME_ID, kind: 'remote-service', name: 'Cloud', status: 'online', agents: [agent], runnableAgentIds: ['pilot'] }] });
          if (pathname.endsWith('/projects')) return json({ projects: [], sessions: [] });
          if (pathname.endsWith('/super-agent/chats')) return json({ conversations: [] });
          return json({});
        })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
      });
      const identity = createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<a href="' + origin + '/auth/callback">Complete test login</a>');
      });
      try {
        product.listen(0, '127.0.0.1');
        identity.listen(0, '127.0.0.1');
        await Promise.all([once(product, 'listening'), once(identity, 'listening')]);
        origin = 'http://127.0.0.1:' + product.address().port;
        idp = 'http://127.0.0.1:' + identity.address().port;
        await context.route('**/*', route => [origin, idp].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
        await context.addInitScript(preference => {
          window.__documentMarker = crypto.randomUUID();
          localStorage.setItem('hf-studio-ui-preferences', JSON.stringify({ theme: preference }));
        }, theme);
        const page = await context.newPage();
        await page.goto(origin + returnTo);
        const home = routePath === '/explore';
        const input = home ? page.getByRole('textbox', { name: 'Create a game' }) : page.locator('.om-sa-composer-editor');
        const promo = page.getByRole('button', { name: 'Close Black Friday popup' });
        if (await promo.isVisible()) await promo.click();
        await input.fill(prompt);
        const actual = new URL(page.url());
        returnTo = actual.pathname + actual.search + actual.hash;
        const documentMarker = await page.evaluate(() => window.__documentMarker);
        const cdp = await context.newCDPSession(page);
        await cdp.send('Page.enable');
        let fullNavigations = 0;
        let mainNavigations = 0;
        cdp.on('Page.frameNavigated', event => { if (!event.frame.parentId) fullNavigations++; });
        page.on('framenavigated', frame => { if (frame === page.mainFrame()) mainNavigations++; });
        const send = () => page.getByRole('button', { name: home ? 'Send' : 'Sign in to send', exact: true }).first();
        await send().click();
        await page.getByRole('button', { name: 'Sign in now', exact: true }).waitFor();
        await assertNotBlank(cdp, routePath + ' outgoing gate');
        await page.getByRole('button', { name: 'Sign in now', exact: true }).click({ noWaitAfter: true });
        assert.equal(writes.length, 0);
        await page.waitForURL(idp + '/login');
        assert.equal(loginRequested, true);
        assert.equal(invalidLogin, false);
        assert.equal(context.pages().length, 1);
        assert.equal(fullNavigations, 1);

        await page.getByRole('link', { name: 'Complete test login' }).click({ noWaitAfter: true });
        await page.waitForURL(origin + returnTo, { waitUntil: 'commit' });
        await assertLoading(cdp, '#root > .motion-loading', routePath + ' returning');
        returnAssets.resolve();
        await input.waitFor({ state: 'visible' });
        await page.waitForFunction(({ home, prompt }) => {
          const input = document.querySelector(home ? '.om-home-agent-input' : '.om-sa-composer-editor');
          return (home ? input?.value : input?.textContent) === prompt;
        }, { home, prompt });
        await assertNotBlank(cdp, routePath + ' restored');
        assert.notEqual(await page.evaluate(() => window.__documentMarker), documentMarker);
        assert.equal(page.url(), origin + returnTo);
        assert.equal(fullNavigations, 2, 'one committed document in each direction');
        assert.ok(mainNavigations <= 3, 'no additional navigation except initial router history bookkeeping');
        assert.equal(writes.length, 0, 'authentication is not permission to send a generation');
      } finally {
        returnAssets.resolve();
        await context.close();
        product.closeAllConnections(); identity.closeAllConnections();
        product.close(); identity.close();
      }
    }
  } finally {
    await browser.close();
  }
});
