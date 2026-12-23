// Run with node --test tests/studio-email-modal-browser.mjs after installing the Playwright browsers.
import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { buildStudioDocumentSecurityHeaders } from '../src/entrypoints/studio-document-headers.ts';
import { chromium, firefox, webkit } from 'playwright';

const studio = 'https://studio.example.test';
const api = 'https://accounts.example.test';
const email = 'visitor@example.test';
const privateValues = /private-flow|fixture-password|527183|unused-response-field|private-challenge/;
const badOrigins = { off: '', insecure: 'http://accounts.example.test', unlisted: 'https://other.example.test', same: studio };
const storage = await build({
  entryPoints: ['studio/src/utils/safeStorage.ts'], write: false, format: 'iife', globalName: 'probe',
});
const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(), loader: 'tsx',
    contents: `
      import { createRoot } from 'react-dom/client';
      import { autoChange, autoClick, autoSubmit } from '@powerformer/tracert/plugins';
      import { EntitlementPromoModal } from './studio/src/motion/EntitlementPromoModal';
      import { startAccountLogin } from './studio/src/motion/accountLogin';
      import { subscribeEntitlementModal } from './studio/src/motion/entitlementModalBus';
      import { getHostedAccountState } from './studio/src/motion/AccountSettings';
      import { setCachedCloudDisklessMode } from './studio/src/utils/cloudRuntime';
      // Exercise the installed DOM plugins without sending any events to a collector.
      let captures = 0;
      const sink = {
        getSpmA: () => '1', getPageContext: () => ({}), recordClickSpm() {},
        capture() { captures++; return { status: 'accepted' }; },
      };
      for (const plugin of [autoClick(), autoSubmit(), autoChange()]) plugin.setup(sink);
      const probe = document.createElement('form');
      const field = document.createElement('input');
      probe.addEventListener('submit', event => event.preventDefault());
      probe.append(field);
      document.body.append(probe);
      field.click();
      field.dispatchEvent(new Event('change', { bubbles: true }));
      probe.requestSubmit();
      probe.remove();
      if (captures !== 3) throw Error('Capture probe not active');
      sink.capture = () => { throw Error('Unexpected login capture'); };

      setCachedCloudDisklessMode(true);
      const root = createRoot(document.querySelector('main'));
      subscribeEntitlementModal(request => root.render(<EntitlementPromoModal {...request} open
        onClose={() => { root.render(null); window.cancelled = true; }}
        onBeforeAuthRedirect={() => window.storageProbe.safeSessionStorage().setItem('saved', 'once')}
        pendingRedirectDraft={{ action: 'create_game', instruction: 'my draft' }}
        onAuthSuccess={() => { window.replayed = true; }}
        onCompleted={() => { window.completed = getHostedAccountState(); root.render(null); }} />));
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

async function run(browser, scenario, mobile) {
  const context = await browser.newContext({ hasTouch: mobile, isMobile: mobile && browser.browserType() !== firefox, viewport: mobile ? { width: 390, height: 844 } : { width: 820, height: 900 } });
  await context.addInitScript({ content: storage.outputFiles[0].text + '\nglobalThis.storageProbe = probe;' });
  await context.addInitScript(({ pattern, api }) => {
    const send = window.fetch;
    window.fetch = (url, init) => {
      if (String(url).startsWith(api + '/') && init?.redirect !== 'error') console.error('Unexpected redirect mode');
      return send(url, init);
    };
    const sensitive = new RegExp(pattern);
    const inspect = value => {
      if (sensitive.test(JSON.stringify(value))) console.error('Private fixture detected');
    };
    for (const method of ['debug', 'log', 'info', 'warn', 'error']) {
      const original = console[method].bind(console);
      console[method] = (...args) => {
        inspect(args);
        original(...args);
      };
    }
    navigator.sendBeacon = (...args) => { inspect(args); return true; };
  }, { pattern: privateValues.source, api });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const beacon = 'https://static.cloudflareinsights.com/beacon.min.js';
  const inject = '<script src="' + beacon + '"></script>';
  const policy = directEmail => buildStudioDocumentSecurityHeaders({ appOrigin: studio, enforce: true, directEmail });
  if (scenario === 'beacon') await page.addInitScript(() => {
    window.violations = [];
    document.addEventListener('securitypolicyviolation', event => {
      window.violations.push([event.disposition, event.effectiveDirective, new URL(event.blockedURI).hostname]);
    });
  });
  const errors = [], posts = [], challenges = new Set();
  let redirects = 0, resolutions = 0, starts = 0, submissions = 0, release;
  page.on('pageerror', () => errors.push('uncaught'));
  page.on('console', event => {
    if (event.text() === 'Unexpected redirect mode') errors.push('Unexpected redirect mode');
    if (event.text() === 'Private fixture detected' || privateValues.test(event.text())) errors.push('Private console output');
  });
  const disabled = Object.hasOwn(badOrigins, scenario);
  const origin = disabled ? badOrigins[scenario] : api;
  const register = ['register', 'expired', 'set_password', 'redirect-code'].includes(scenario);
  let redirected = false;
  page.on('request', request => { if (request.redirectedFrom()) redirected = true; });
  const kind = scenario === 'set_password' ? scenario : 'register';
  const flowId = 'private-flow'.padEnd(43, 'x');
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/studio\//, '/');
    const html = (body, headers) => route.fulfill({ contentType: 'text/html', body, headers });
    if (url.href === beacon) return route.fulfill({ contentType: 'text/javascript', body: 'window.beaconExecuted = true;' });
    if (path === '/api/security/csp-report') return route.fulfill({ status: 204 });
    if (privateValues.test(url.href) || (url.origin !== api && privateValues.test(request.postData() ?? ''))) errors.push('Unexpected destination');
    if (url.origin === studio) {
      if (path === '/control') return html(inject, policy(false));
      if (path === '/agent') return html(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
        <meta name="od-public-base" content="/studio" data-origin="${studio}" data-api="/studio" data-auth="/studio" data-assets="/studio">
        <meta name="auth-fixture" data-hosted-popup-issuer="${api}" ${origin ? 'data-hosted-popup-origin="' + origin + '"' : ''}>
        ${scenario === 'beacon' ? inject : ''}<textarea>my draft</textarea><main></main><script type="module" src="/app.js"></script>`,
        scenario === 'beacon' ? policy(true) : undefined);
      if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: outputFiles[0].text });
      if (path === '/auth/login') {
        if (url.searchParams.get('prompt') === 'none') {
          const landing = '/studio/auth/silent-complete' + (scenario === 'silent-miss' ? '?od_sso=miss' : '');
          return html(`<script>history.replaceState(null, '', ${JSON.stringify(landing)})</script>`);
        }
        if (!disabled && url.searchParams.get('prompt') !== 'login') errors.push('Expected interactive recovery');
        redirects++;
        return html('Hosted login');
      }
      if (path === '/auth/session') return route.fulfill({ json: { authenticated: true } });
      if (path.endsWith('/account/summary')) return route.fulfill({ json: {
        authenticated: true, user: { id: 'studio-id', appUserId: scenario === 'mismatch' ? 'other' : 'account-id', email },
      } });
    }
    if (url.origin === 'https://challenges.cloudflare.com') {
      return route.fulfill({ contentType: 'text/javascript', body: `
        let count = 0;
        window.turnstile = { render(el, options) {
          if (options.action) throw Error('Unexpected action');
          const id = 'private-challenge-' + (++count);
          options.callback(id);
          return id;
        }, remove() {} };
      ` });
    }
    if (url.origin === api) {
      const [, prefix, ...segments] = url.pathname.split('/');
      if (prefix !== 'api' || url.search) errors.push('Unexpected API path');
      const endpoint = segments.join('/');
      const headers = { 'access-control-allow-origin': studio, 'access-control-allow-credentials': 'true',
        'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET, POST' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      // WebKit rejects synthetic 3xx responses. Assert Fetch's redirect mode above and
      // simulate the network error there. Chromium and Firefox receive the actual 307.
      const redirect = location => browser.browserType() === webkit ? route.abort('failed')
        : route.fulfill({ status: 307, headers: { ...headers, location } });
      const json = (data, status = 200) => route.fulfill({ headers, json: data, status });
      if (endpoint === 'v1/auth/providers') return json({ apiUrl: 'https://other.example.test', providers: ['email','google'], turnstile: { enabled: true, siteKey: 'test' } });
      if (endpoint === 'auth/account/resolve') {
        resolutions++;
        return json({ current: { appUserId: 'account-id', email: scenario === 'wrong-email' ? 'other@example.test' : email,
          sessionId: scenario === 'changed' ? String(resolutions) : 'same' } });
      }
      if (request.method() === 'POST') {
        if (request.redirectedFrom()) errors.push('Credential request followed a redirect');
        posts.push(path);
        const body = request.postDataJSON();
        if (path.endsWith('/start') || path.endsWith('/sign-in/email')) {
          if (body.email !== email || !body.turnstileToken || challenges.has(body.turnstileToken)) errors.push('Invalid challenge or email');
          challenges.add(body.turnstileToken);
        }
        if (endpoint === 'auth/email-flow/start') {
          if (++starts > 1 && scenario === 'register' && body.flowId !== flowId) errors.push('Wrong resend');
          return json(register ? { kind, stage: 'verify', email, flowId } : { kind: 'password' });
        }
        if (endpoint === 'auth/email-flow/verify') {
          if (body.flowId !== flowId || body.otp !== '527183') errors.push('Wrong verification');
          if (scenario === 'redirect-code') return redirect(api + '/unexpected');
          if (scenario === 'expired') return json({ code: 'EMAIL_FLOW_EXPIRED' }, 400);
          return json({ stage: 'profile', kind, needsName: kind === 'register', email });
        }
        if (endpoint === (register ? 'auth/email-flow/complete' : 'auth/sign-in/email')) {
          if (body.password !== 'fixture-password' || (register && (body.flowId !== flowId || Boolean(body.name) !== (kind === 'register')))) errors.push('Wrong completion');
          if (++submissions === 1) {
            if (scenario === 'redirect-password') return redirect('https://other.example.test/unexpected');
            if (scenario === 'unavailable') return json({ code: 'TURNSTILE_UNAVAILABLE' }, 503);
            if (scenario === 'wrong') return json({ code: 'INVALID_EMAIL_OR_PASSWORD', message: 'unused-response-field' }, 401);
            if (scenario === 'challenge') return json({ code: 'TURNSTILE_FAILED' }, 403);
            if (scenario === 'limited') return json({ retryAfterSeconds: 2 }, 429);
            if (scenario === 'close') await new Promise(resolve => { release = resolve; });
          }
          return json({ token: 'unused-response-field' });
        }
      }
    }
    errors.push('Unexpected request');
    return route.abort();
  });
  try {
    if (scenario === 'beacon') {
      await page.goto(studio + '/control');
      assert.equal(await page.evaluate(() => window.beaconExecuted), true);
      assert.deepEqual(await page.evaluate(() => window.violations), []);
    }
    await page.goto(studio + '/studio/agent');
    if (!disabled) {
      const submit = page.locator('button[type=submit]');
      const password = page.locator('input[type=password]');
      const address = page.locator('input[type=email]');
      await address.fill(email);
      const protectedDialog = page.locator('dialog[data-studio-auth-private][data-tracert-ignore][data-tracert-mask]' +
        '[data-ph-no-capture][data-clarity-mask="true"][data-sentry-block][data-sentry-mask]');
      assert.equal(await protectedDialog.locator('input[type=email]').count(), 1);
      await page.waitForFunction(() => !document.querySelector('button[type=submit]').disabled);
      await address.press('Enter');
      if (register) {
        if (scenario === 'register') {
          const resend = page.getByRole('button', { name: /^Resend/ });
          assert.equal(await resend.isDisabled(), true);
          await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 61_000; });
          await resend.click();
          await page.getByText(/^Resend in/).waitFor();
          assert.equal(starts, 2);
        }
        await protectedDialog.locator('[autocomplete=one-time-code]').fill('527183');
        await submit.click();
        if (scenario === 'expired') {
          await page.getByText('Start again', { exact: true }).click();
          await page.locator('input[type=email]').waitFor();
          assert.equal(submissions, 0);
        } else if (scenario === 'register') await page.locator('[autocomplete=nickname]').fill('Visitor');
      }
      if (!['expired', 'redirect-code'].includes(scenario)) {
        await protectedDialog.locator('input[type=password]').fill('fixture-password');
        await submit.click();
        if (['wrong', 'challenge', 'limited'].includes(scenario)) {
          await page.getByRole('alert').waitFor();
          assert.equal(await password.inputValue(), '');
          if (scenario === 'limited') {
            assert.equal(await submit.isDisabled(), true);
            await page.waitForFunction(() => !document.querySelector('button[type=submit]').disabled);
          }
          assert.equal(submissions, 1);
          await password.fill('fixture-password');
          await password.press('Enter');
        }
        if (scenario === 'close') {
          await page.waitForFunction(() => document.querySelector('button[type=submit]').disabled);
          await page.keyboard.press('Escape');
          await page.waitForFunction(() => window.cancelled);
          assert.equal(typeof release, 'function');
          release();
          await page.evaluate(() => window.login());
          await page.locator('input[type=email]').waitFor();
          assert.equal(resolutions, 0);
          assert.equal(await page.evaluate(() => !!window.completed), false);
        }
      }
    }
    if (disabled || ['redirect-password', 'redirect-code', 'unavailable', 'silent-miss', 'wrong-email', 'mismatch', 'changed'].includes(scenario)) {
      await page.waitForURL('**/auth/login?*');
      assert.equal(redirects, 1);
      if (!disabled) assert.equal(submissions, scenario === 'redirect-code' ? 0 : 1);
      if (disabled) {
        assert.equal(posts.length, 0);
        assert.equal(await page.locator('input[type=password]').count(), 0);
      } else assert.ok(await page.evaluate(() => JSON.stringify(window.storageProbe.safeSessionStorage()).includes('my draft')));
    } else if (!['expired', 'close'].includes(scenario)) {
      await page.waitForFunction(() => window.completed === 'signed-in');
      assert.equal(await page.locator('textarea').inputValue(), 'my draft');
      assert.equal(await page.evaluate(() => !!window.replayed), false);
      assert.equal(redirects, 0);
      assert.equal(resolutions, 2);
    }
    const leaked = await page.evaluate(pattern => new RegExp(pattern).test(JSON.stringify([
      window.storageProbe.safeSessionStorage(), window.storageProbe.safeLocalStorage(),
    ])), privateValues.source);
    if (scenario === 'beacon') {
      assert.equal(await page.evaluate(() => !!window.beaconExecuted), false);
      assert.deepEqual(await page.evaluate(() => window.violations), [['enforce', 'script-src-elem', 'static.cloudflareinsights.com']]);
    }
    assert.equal(leaked, false);
    assert.equal(redirected, false);
    if (scenario.startsWith('redirect-')) assert.equal(posts.length, 2);
    assert.deepEqual(errors, []);
  } catch (error) {
    throw new Error(JSON.stringify({ scenario, posts, errors, redirects, resolutions, submissions }), { cause: error });
  } finally {
    release?.();
    await context.close();
  }
}

for (const engine of [chromium, firefox, webkit]) {
  test(engine.name(), async t => {
    const browser = await engine.launch();
    try {
      for (const scenario of ['beacon', 'password', 'register', 'set_password', 'expired', 'wrong', 'challenge', 'limited', 'close',
        'unavailable', 'silent-miss', 'wrong-email', 'mismatch', 'changed', 'redirect-password', 'redirect-code', ...Object.keys(badOrigins)]) {
        await t.test(scenario, () => run(browser, scenario, ['register', 'wrong', 'limited'].includes(scenario)));
      }
    } finally {
      await browser.close();
    }
  });
}
