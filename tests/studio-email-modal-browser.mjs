// Run with node --test tests/studio-email-modal-browser.mjs after installing the Playwright browsers.
import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium, firefox, webkit } from 'playwright';

const studio = 'https://studio.example.test';
const api = 'https://accounts.example.test';
const email = 'visitor@example.test';
const privateValues = /private-flow|fixture-password|527183|unused-response-field/;
const storage = await build({
  entryPoints: ['studio/src/utils/safeStorage.ts'], write: false, format: 'iife', globalName: 'probe',
});
const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(), loader: 'tsx',
    contents: `
      import { createRoot } from 'react-dom/client';
      import { EntitlementPromoModal } from './studio/src/motion/EntitlementPromoModal';
      import { startAccountLogin } from './studio/src/motion/accountLogin';
      import { subscribeEntitlementModal } from './studio/src/motion/entitlementModalBus';
      import { getHostedAccountState } from './studio/src/motion/AccountSettings';
      import { setCachedCloudDisklessMode } from './studio/src/utils/cloudRuntime';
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
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [], posts = [], challenges = new Set();
  let redirects = 0, resolutions = 0, starts = 0, submissions = 0, release;
  page.on('pageerror', () => errors.push('uncaught'));
  page.on('console', event => { if (privateValues.test(event.text())) errors.push('Private console output'); });
  const register = ['register', 'expired', 'set_password'].includes(scenario);
  const kind = scenario === 'set_password' ? scenario : 'register';
  const flowId = 'private-flow'.padEnd(43, 'x');
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/studio\//, '/');
    const html = body => route.fulfill({ contentType: 'text/html', body });
    if (privateValues.test(url.href) || (url.origin !== api && privateValues.test(request.postData() ?? ''))) errors.push('Unexpected destination');
    if (url.origin === studio) {
      if (path === '/agent') return html(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
        <meta name="od-public-base" content="/studio" data-origin="${studio}" data-api="/studio" data-auth="/studio" data-assets="/studio">
        <meta name="auth-fixture" ${scenario === 'off' ? '' : 'data-hosted-popup-origin="' + api + '"'}>
        <textarea>my draft</textarea><main></main><script type="module" src="/app.js"></script>`);
      if (path === '/app.js') return route.fulfill({ contentType: 'text/javascript', body: outputFiles[0].text });
      if (path === '/auth/login') {
        if (url.searchParams.get('prompt') === 'none') {
          const landing = '/studio/auth/silent-complete' + (scenario === 'silent-miss' ? '?od_sso=miss' : '');
          return html(`<script>history.replaceState(null, '', ${JSON.stringify(landing)})</script>`);
        }
        if (scenario !== 'off' && url.searchParams.get('prompt') !== 'login') errors.push('Expected interactive recovery');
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
          const id = 'widget-' + (++count);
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
      const json = (data, status = 200) => route.fulfill({ headers, json: data, status });
      if (endpoint === 'v1/auth/providers') return json({ providers: ['email','google'], turnstile: { enabled: true, siteKey: 'test' } });
      if (endpoint === 'auth/account/resolve') {
        resolutions++;
        return json({ current: { appUserId: 'account-id', email: scenario === 'wrong-email' ? 'other@example.test' : email,
          sessionId: scenario === 'changed' ? String(resolutions) : 'same' } });
      }
      if (request.method() === 'POST') {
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
          if (scenario === 'expired') return json({ code: 'EMAIL_FLOW_EXPIRED' }, 400);
          return json({ stage: 'profile', kind, needsName: kind === 'register', email });
        }
        if (endpoint === (register ? 'auth/email-flow/complete' : 'auth/sign-in/email')) {
          if (body.password !== 'fixture-password' || (register && (body.flowId !== flowId || Boolean(body.name) !== (kind === 'register')))) errors.push('Wrong completion');
          if (++submissions === 1) {
            if (scenario === 'unavailable') return json({ code: 'TURNSTILE_UNAVAILABLE' }, 503);
            if (scenario === 'wrong') return json({ code: 'INVALID_EMAIL_OR_PASSWORD' }, 401);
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
    await page.goto(studio + '/studio/agent');
    if (scenario !== 'off') {
      const submit = page.locator('button[type=submit]');
      const password = page.locator('input[type=password]');
      const address = page.locator('input[type=email]');
      await address.fill(email);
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
        await page.locator('[autocomplete=one-time-code]').fill('527183');
        await submit.click();
        if (scenario === 'expired') {
          await page.getByText('Start again', { exact: true }).click();
          await page.locator('input[type=email]').waitFor();
          assert.equal(submissions, 0);
        } else if (kind === 'register') await page.locator('[autocomplete=nickname]').fill('Visitor');
      }
      if (scenario !== 'expired') {
        await password.fill('fixture-password');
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
    if (['off', 'unavailable', 'silent-miss', 'wrong-email', 'mismatch', 'changed'].includes(scenario)) {
      await page.waitForURL('**/auth/login?*');
      assert.equal(redirects, 1);
      if (scenario !== 'off') assert.equal(submissions, 1);
      if (scenario === 'off') assert.equal(posts.length, 0);
      else assert.ok(await page.evaluate(() => JSON.stringify(window.storageProbe.safeSessionStorage()).includes('my draft')));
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
    assert.equal(leaked, false);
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
      for (const scenario of ['password', 'register', 'set_password', 'expired', 'wrong', 'challenge', 'limited', 'close',
        'unavailable', 'silent-miss', 'wrong-email', 'mismatch', 'changed', 'off']) {
        await t.test(scenario, () => run(browser, scenario, ['register', 'wrong', 'limited'].includes(scenario)));
      }
    } finally {
      await browser.close();
    }
  });
}
