// Run after build:studio with node --test tests/studio-home-popup-browser.mjs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { AUTH_POPUP_ATTEMPT_ID_RE, AUTH_POPUP_MESSAGE_TYPE } from '../shared/auth-popup.ts';
import { PILOT_RUNTIME_ID } from '../shared/agent-runtimes.ts';
import { SUPER_AGENT_API } from '../shared/super-agent.ts';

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
    let invalidLogin = false;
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
        const id = url.searchParams.get('popup_id');
        if (url.searchParams.get('popup') !== '1' || !id || !AUTH_POPUP_ATTEMPT_ID_RE.test(id)) {
          invalidLogin = true;
          return route.fulfill({ status: 400, body: 'Expected a correlated popup login' });
        }
        const attemptId = JSON.stringify(id);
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
    let phase = 'gate';
    let captureError;
    const frames = [];
    const samples = (async () => {
      while (recording) {
        const samplePhase = phase;
        const image = await page.screenshot({ timeout: 15_000 });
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
        const pixelCount = pixels.length / 3;
        frames.push({ phase: samplePhase, blank: white / pixelCount >= 0.995 || Math.max(0, ...darkColors.values()) / pixelCount >= 0.995 });
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    })().catch(error => { captureError = error; });
    try {
      await page.getByRole('button', { name: 'Send', exact: true }).first().click();
      const [popup] = await Promise.all([
        page.waitForEvent('popup', { timeout: 10_000 }),
        page.getByRole('button', { name: 'Sign in now', exact: true }).click(),
      ]);
      phase = 'popup';
      assert.equal(await input.inputValue(), prompt);
      assert.equal(writes.length, 0);
      assert.equal(await page.evaluate(() => sessionStorage.getItem('openmotion.auth.pending-draft.v1')), null);
      await page.waitForTimeout(250);
      phase = 'return';
      await popup.getByRole('button', { name: 'Complete test login' }).click();
      await page.waitForURL(url => url.pathname === '/agent/' + chatId);
      await page.waitForFunction(() => !document.querySelector('dialog[open]'));
      await page.waitForFunction(() => document.querySelector('.om-sa-composer-editor'));
      await page.waitForTimeout(350);
      assert.equal(await page.evaluate(() => window.__documentMarker), documentMarker);
      assert.equal(fullNavigations, 0);
      assert.equal(writes.length, 2);
      assert.equal(writes[0].pathname, SUPER_AGENT_API + '/chats');
      assert.equal(writes[0].body.intent, 'game');
      assert.equal(writes[1].pathname, SUPER_AGENT_API + '/chats/' + chatId + '/turn');
      assert.equal(writes[1].body.mode, 'game');
      assert.equal(writes[1].body.text, prompt);
      assert.equal(writes[1].body.requestId, writes[0].body.requestId);
    } finally {
      recording = false;
      await samples;
    }
    assert.ifError(captureError);
    assert.equal(invalidLogin, false);
    assert.ok(frames.some(frame => frame.phase === 'popup'), 'capture the visible popup interval');
    assert.ok(frames.some(frame => frame.phase === 'return'), 'capture the callback and Agent transition');
    assert.ok(frames.every(frame => !frame.blank), 'no sampled full-window white or uniform dark frame');
    await context.close();
  } finally {
    await browser.close();
  }
});
