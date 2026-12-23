// Run with node --test tests/studio-hosted-popup-browser.mjs after installing the Playwright browsers.
import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, firefox, webkit } from 'playwright';

const studio = 'https://studio.example.test';
const api = 'https://accounts.example.test';
const email = 'visitor@example.test';
const privateValues = /unused-response-field/;
const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(), loader: 'tsx',
    contents: `
      import { createRoot } from 'react-dom/client';
      import { EntitlementPromoModal } from './studio/src/motion/EntitlementPromoModal';
      import { startAccountLogin } from './studio/src/motion/accountLogin';
      import { subscribeEntitlementModal } from './studio/src/motion/entitlementModalBus';
      import { startOdSilentSignInIfEligible } from './studio/src/motion/odSilentSignIn';
      import { getHostedAccountState } from './studio/src/motion/AccountSettings';
      import { setCachedCloudDisklessMode } from './studio/src/utils/cloudRuntime';
      setCachedCloudDisklessMode(true);
      const root = createRoot(document.querySelector('main'));
      subscribeEntitlementModal(request => root.render(<EntitlementPromoModal {...request} open
        onClose={() => { root.render(null); window.cancelled = true; }}
        onBeforeAuthRedirect={() => sessionStorage.setItem('saved', 'once')}
        pendingRedirectDraft={{ action: 'create_game', instruction: 'my draft' }}
        onAuthSuccess={() => { window.replayed = true; }}
        onCompleted={() => { window.completed = getHostedAccountState(); root.render(null); }} />));
      window.auto = startOdSilentSignInIfEligible;
      window.login = () => startAccountLogin({ hookId: 'header_signin', entryId: 'fixture' });
      window.login();
    `,
  },
  bundle: true, write: false, format: 'esm', jsx: 'automatic', banner: { js: 'const emptyGlob = () => ({});' }, outfile: 'application.js', loader: { '.css': 'empty', '.svg': 'dataurl' },
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}', 'import.meta.glob': 'emptyGlob' },
  plugins: [{
    name: 'english-only',
    setup(plugin) {
      plugin.onResolve({ filter: /^virtual:openmotion-i18n/ }, args => ({ path: args.path, namespace: 'english' }));
      plugin.onLoad({ filter: /.*/, namespace: 'english' }, () => ({
        contents: 'export const knownMessageDeltas = [], legacyZhReverse = {}; export default {}',
      }));
    },
  }],
});

const providerOrigins = { google: 'https://accounts.google.com', github: 'https://github.com', apple: 'https://appleid.apple.com' };
async function run(browser, scenario) {
  const mobile = scenario === 'mobile';
  const context = await browser.newContext(mobile
    ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: browser.browserType() !== firefox }
    : { viewport: { width: 720, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(9000);
  // WebKit's interception API rejects synthetic 302s. Model Fetch's redirect rejection
  // only when the client explicitly requested it, otherwise the normal stub succeeds.
  const simulateRedirect = scenario === 'service-redirect' && browser.browserType() === webkit;
  if (simulateRedirect) await page.addInitScript(() => {
    const send = window.fetch;
    window.fetch = (url, init) => String(url).endsWith('/sign-in/social') && init?.redirect === 'error'
      ? Promise.reject(new TypeError('Redirect refused')) : send(url, init);
  });
  const errors = [], requests = [];
  const provider = Object.hasOwn(providerOrigins, scenario) ? scenario : 'google';
  let redirects = 0, callback, ready = false, resolutions = 0, exchanges = 0;
  page.on('pageerror', error => errors.push(error.name));
  page.on('console', event => { if (privateValues.test(event.text())) errors.push('Private console output'); });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/studio\//, '/');
    const html = body => route.fulfill({ contentType: 'text/html', body });
    if (privateValues.test(url.href + request.postData())) errors.push('Unexpected data');
    if (url.origin === studio) {
      if (path === '/agent') return html(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
        <meta name="od-public-base" content="/studio" data-origin="${studio}" data-api="/studio" data-auth="/studio" data-assets="/studio">
        <meta name="auth-fixture" data-hosted-popup-issuer="${api}" ${scenario === 'off' ? '' : 'data-hosted-popup-origin="' + api + '"'}>
        <textarea>my draft</textarea><main></main><script type="module" src="/app.js"></script>`);
      if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: outputFiles[0].text });
      if (path === '/auth/login') {
        if (url.searchParams.has('popup')) {
          ready = true;
          return html(`<script>
            const result = { type: 'om:auth-popup-result', attemptId: ${JSON.stringify(url.searchParams.get('popup_id'))}, status: 'success', ts: Date.now() };
            if (${scenario === 'github'}) {
              window.opener = null;
              localStorage.setItem('om_auth_popup_signal_v1', JSON.stringify(result));
            } else if (${scenario === 'apple'}) {
              window.opener = null;
              new BroadcastChannel('om_auth_popup_v1').postMessage(result);
            } else if (${scenario !== 'refocus'}) opener?.postMessage(result, location.origin);
            window.close();
          </script>`);
        }
        if (url.searchParams.get('prompt') === 'none') {
          exchanges++;
          const landing = '/studio' + url.searchParams.get('returnTo') + (scenario === 'silent-miss' ? '&od_sso=miss' : '');
          return html(`<script>history.replaceState(null, '', ${JSON.stringify(landing)})</script>`);
        }
        redirects++;
        return html('Hosted login');
      }
      if (path === '/auth/session') return route.fulfill({ json: {
        authenticated: false, popupReady: ready && request.headers()['x-studio-popup-id'] === callback?.searchParams.get('popup_id'),
      } });
      if (path.endsWith('/account/summary')) return route.fulfill({ json: {
        authenticated: true, user: { id: 'studio-id', appUserId: scenario === 'mismatch' ? 'other' : 'account-id', email },
      } });
    }
    if (url.origin === providerOrigins[provider]) {
      if (scenario === 'closed' || scenario === 'refocus') return html('<script>window.close()</script>');
      if (scenario === 'slow' || scenario === 'another-tab') return html('Waiting');
      return route.fulfill({
        contentType: 'text/html',
        headers: scenario === 'apple' ? { 'cross-origin-opener-policy': 'same-origin' } : {},
        body: `<script>location.replace(${JSON.stringify(callback.href)})</script>`,
      });
    }
    if (url.origin === api) {
      const headers = { 'access-control-allow-origin': studio, 'access-control-allow-credentials': 'true',
        'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET, POST' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      const json = (data, status = 200) => route.fulfill({ headers, json: data, status });
      requests.push(path);
      if (path.endsWith('/providers')) return json({ providers: ['email','google','github','apple'] });
      if (path.endsWith('/sign-in/social')) {
        const input = request.postDataJSON();
        callback = new URL(input.callbackURL);
        if (input.provider !== provider || callback.origin !== studio || callback.pathname !== '/studio/auth/login' ||
            callback.searchParams.get('prompt') !== 'none' || !callback.searchParams.get('popup_id')) errors.push('Invalid handoff');
        if (scenario === 'unavailable') return json({}, 503);
        if (scenario === 'service-redirect' && !simulateRedirect) return route.fulfill({
          status: 302, headers: { ...headers, location: 'https://untrusted.example.test/redirect' },
        });
        return json({ url: (scenario === 'wrong-origin' ? 'https://untrusted.example.test' : providerOrigins[provider]) + '/authorize',
          token: 'unused-response-field' });
      }
      if (path.endsWith('/account/resolve')) {
        resolutions++;
        return json({ current: { appUserId: 'account-id', email, sessionId: scenario === 'changed' ? String(resolutions) : 'same' } });
      }
    }
    errors.push('Unexpected request ' + path);
    return route.abort();
  });
  try {
    if (scenario === 'slow') await page.clock.install();
    await page.goto(studio + '/studio/agent');
    if (scenario !== 'off') {
      const button = page.locator('[data-auth-provider=' + provider + ']');
      await button.waitFor();
      assert.equal(await page.locator('input[type=password]').count(), 0);
      assert.equal(await page.evaluate(() => window.auto()), null);
      if (scenario === 'blocked') await page.evaluate(() => { window.open = () => null; });
      const popupOpened = scenario === 'another-tab' ? page.waitForEvent('popup') : null;
      if (mobile) await button.tap();
      else await button.click();
      if (scenario === 'another-tab') {
        const popup = await popupOpened;
        assert.ok(popup);
        await popup.waitForURL('**/authorize');
        const next = await context.newPage();
        await next.goto(studio + '/studio/agent');
        await next.locator('[data-auth-provider=google]').waitFor();
        await page.waitForFunction(() => window.cancelled);
        assert.equal(await page.locator('textarea').inputValue(), 'my draft');
        assert.equal(redirects, 0);
        assert.equal(exchanges, 0);
        assert.deepEqual(errors, []);
        return;
      }
      if (scenario === 'slow') {
        await page.clock.fastForward(9 * 60_000);
      } else if (scenario === 'closed' || scenario === 'refocus') {
        await button.waitFor();
        assert.equal(redirects, 0);
        assert.equal(exchanges, 0);
        if (scenario === 'closed') {
          assert.equal(await page.locator('textarea').inputValue(), 'my draft');
          assert.deepEqual(errors, []);
          return;
        }
        ready = true;
        await page.dispatchEvent('body', 'focus', { bubbles: true });
      }
    }
    if (['off', 'blocked', 'unavailable', 'silent-miss', 'mismatch', 'changed', 'wrong-origin', 'service-redirect', 'slow'].includes(scenario)) {
      await page.waitForURL('**/auth/login?*');
      assert.equal(redirects, 1);
      const stored = await page.evaluate('JSON.stringify(sessionStorage)');
      if (scenario === 'off') assert.deepEqual(requests, []);
      else {
        assert.match(stored, /my draft/);
        assert.match(stored, /saved/);
        assert.doesNotMatch(stored, /autoResume\\":true/);
      }
    } else {
      await page.waitForFunction(() => window.completed === 'signed-in');
      assert.equal(await page.locator('textarea').inputValue(), 'my draft');
      assert.equal(await page.evaluate(() => !!window.replayed), false);
      assert.equal(redirects, 0);
      assert.equal(resolutions, 2);
      assert.equal(exchanges, 1);
    }
    assert.doesNotMatch(await page.evaluate('JSON.stringify([sessionStorage, localStorage])'), privateValues);
    assert.deepEqual(errors, []);
  } catch (error) {
    throw new Error(JSON.stringify({ scenario, requests, errors, redirects, exchanges }), { cause: error });
  } finally {
    await context.close();
  }
}

for (const engine of [chromium, firefox, webkit]) {
  test(engine.name(), async t => {
    const browser = await engine.launch();
    try {
      for (const scenario of ['google', 'github', 'apple', 'mobile', 'blocked', 'closed', 'refocus', 'slow',
        'silent-miss', 'unavailable', 'mismatch', 'changed', 'wrong-origin', 'service-redirect', 'another-tab', 'off']) {
        await t.test(scenario, () => run(browser, scenario));
      }
    } finally {
      await browser.close();
    }
  });
}
