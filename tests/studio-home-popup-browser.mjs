// Run after build:studio with node --test tests/studio-home-popup-browser.mjs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { AUTH_POPUP_MESSAGE_TYPE } from '../shared/auth-popup.ts';
import { PILOT_RUNTIME_ID } from '../shared/agent-runtimes.ts';

const build = new URL('../studio/build/', import.meta.url);
const origin = 'http://localhost:33411';
const prompt = 'Race gliders through a canyon.';
const chatId = '44444444-4444-4444-4444-444444444444';
const agent = {
  id: 'pilot', label: 'Pilot', installed: true, auth: 'signed-in',
  models: [{ id: 'cloud-model', label: 'Cloud model', default: true }],
};
const chat = {
  id: chatId, title: 'Sky race', intent: 'game', state: 'idle', runtimeId: PILOT_RUNTIME_ID,
  engine: 'pilot', model: 'cloud-model', permissionMode: 'auto', messages: [],
  approvals: [], artifacts: [],
};
const types = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2', '.json': 'application/json' };

test('Home guest Send uses a popup, preserves the document and resumes the exact brief without a blank page', { timeout: 90_000 }, async () => {
  const html = (await readFile(new URL('index.html', build), 'utf8')).replace('</head>',
    '<script>window.__OM_SOURCE_PRODUCT__="opengame"</script><meta name="openmotion-runtime" content="cloud-diskless"><meta name="openmotion-auth" content="guest" data-one-tap="0"><meta name="cloud-features" content="gameStudio"></head>');
  const browser = await chromium.launch({ executablePath: process.env.HYPERFRAMES_BROWSER_PATH || (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'), headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'en-US', serviceWorkers: 'block' });
    let signedIn = false;
    const writes = [];
    await context.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      const pathname = url.pathname;
      const json = (value, status = 200) => route.fulfill({ json: value, status });
      if (pathname === '/explore' || pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
      if (pathname.startsWith('/editor-assets/')) {
        try {
          return await route.fulfill({ contentType: types[path.extname(pathname)] || 'application/octet-stream', body: await readFile(new URL('.' + pathname, build)) });
        } catch { return route.abort(); }
      }
      // An offline OIDC provider fixture: a verified callback is emitted only
      // after the fixture sets its session. No production auth or paid APIs are used.
      if (pathname === '/auth/login') {
        assert.equal(url.searchParams.get('popup'), '1');
        const attemptId = JSON.stringify(url.searchParams.get('popup_id'));
        return route.fulfill({ contentType: 'text/html', body: '<button id="login">Complete test login</button><script>document.querySelector("#login").onclick=async()=>{await fetch("/auth/test-session",{method:"POST"});opener.postMessage({type:' + JSON.stringify(AUTH_POPUP_MESSAGE_TYPE) + ',status:"success",attemptId:' + attemptId + ',ts:Date.now()},location.origin);window.close();}</script>' });
      }
      if (pathname === '/auth/test-session') { signedIn = true; return json({ ok: true }); }
      if (pathname === '/auth/session') return json({ authenticated: signedIn });
      if (pathname.includes('/template-catalog')) return json({ items: [], total: 0, next: null, catalogVersion: 'test' });
      if (pathname.endsWith('/games')) return json({ games: [], counts: {}, total: 0, nextOffset: null });
      if (!signedIn) return json({ code: 'UNAUTHORIZED', errorCode: 'auth_required', sessionExpired: false, error: 'Authentication required' }, 401);
      if (pathname.endsWith('/account/summary')) return json({ authenticated: true, user: { id: 'test-user' }, activeWorkspace: { id: 'test-workspace' }, billing: { plan: 'free' } });
      if (pathname.endsWith('/settings/agents')) return json({ agents: [agent] });
      if (pathname.endsWith('/agent-runtimes')) return json({ deploymentMode: 'cloud', defaultRuntimeId: PILOT_RUNTIME_ID, localDirectAvailable: false, runtimes: [{ id: PILOT_RUNTIME_ID, kind: 'remote-service', name: 'Cloud', status: 'online', agents: [agent], runnableAgentIds: ['pilot'] }] });
      if (pathname.endsWith('/projects')) return json({ projects: [], sessions: [] });
      if (pathname.endsWith('/super-agent/chats') || pathname.endsWith('/super-agent/chats/' + chatId + '/turn')) {
        if (req.method() === 'POST') {
          writes.push({ pathname, body: req.postDataJSON() });
          return json({ conversation: chat });
        }
        return json({ conversations: [] });
      }
      if (pathname.endsWith('/super-agent/chats/' + chatId)) return json({ conversation: chat });
      return json({});
    });
    await context.addInitScript(() => { window.__documentMarker = crypto.randomUUID(); });
    const page = await context.newPage();
    await page.goto(origin + '/explore?od_bf_seen=1');
    const input = page.getByRole('textbox', { name: 'Create a game' });
    await input.fill(prompt);
    const promo = page.getByRole('button', { name: 'Close Black Friday popup' });
    if (await promo.isVisible()) await promo.click();
    const documentMarker = await page.evaluate(() => window.__documentMarker);
    const cdp = await context.newCDPSession(page);
    let fullNavigations = 0;
    await cdp.send('Page.enable');
    cdp.on('Page.frameNavigated', event => { if (!event.frame.parentId) fullNavigations++; });
    let recording = true;
    const whiteFrames = [];
    const samples = (async () => {
      while (recording) {
        const image = await page.screenshot({ timeout: 15_000 });
        const pixels = await sharp(image).removeAlpha().resize(32, 18).raw().toBuffer();
        let white = 0;
        for (let i = 0; i < pixels.length; i += 3) {
          if (pixels[i] >= 245 && pixels[i + 1] >= 245 && pixels[i + 2] >= 245) white++;
        }
        whiteFrames.push(white / (pixels.length / 3));
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    })();
    try {
      await page.getByRole('button', { name: 'Send', exact: true }).first().click();
      const popupPromise = page.waitForEvent('popup');
      await page.getByRole('button', { name: 'Sign in now', exact: true }).click();
      const popup = await popupPromise;
      assert.equal(await input.inputValue(), prompt);
      assert.equal(writes.length, 0);
      assert.equal(await page.evaluate(() => sessionStorage.getItem('openmotion.auth.pending-draft.v1')), null);
      await popup.getByRole('button', { name: 'Complete test login' }).click();
      await page.waitForURL(url => url.pathname === '/agent/' + chatId);
      await page.waitForFunction(() => !document.querySelector('dialog[open]'));
      await page.waitForFunction(() => document.querySelector('.om-sa-composer-editor'));
      await page.waitForTimeout(350);
      assert.equal(await page.evaluate(() => window.__documentMarker), documentMarker);
      assert.equal(fullNavigations, 0);
      assert.equal(writes.length, 2);
      assert.equal(writes[1].body.text, prompt);
      assert.equal(writes[1].body.requestId, writes[0].body.requestId);
    } finally {
      recording = false;
      await samples;
    }
    assert.ok(whiteFrames.length >= 2, 'capture at least two frames');
    assert.ok(whiteFrames.every(ratio => ratio < 0.995), 'no sampled full-window white frame');
    await context.close();
  } finally {
    await browser.close();
  }
});
