// Run after build:studio with node --test tests/studio-upgrade-attribution-browser.mjs.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { PILOT_RUNTIME_ID } from '../shared/agent-runtimes.ts';

const build = new URL('../studio/build/', import.meta.url);
const designSystem = new URL('../packages/design-system/', import.meta.url);
const origin = 'https://opengame.test';
const incoming = new URLSearchParams({
  tracking_context: '22222222-2222-2222-2222-222222222222',
  od_campaign_id: 'qa_camp_02',
  utm_source: 'qa_test',
  utm_medium: 'social',
});
const contentTypes = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' };

function assertAttribution(href) {
  const url = new URL(href, origin);
  for (const [key, value] of incoming) assert.equal(url.searchParams.get(key), value, key);
  assert.equal(url.searchParams.has('access_token'), false);
  assert.equal(url.searchParams.has('unknown'), false);
}

test('signed-in Studio preserves landing attribution on upgrade links and API requests across a page reload', { timeout: 60_000 }, async () => {
  const html = (await readFile(new URL('index.html', build), 'utf8')).replace('</head>',
    '<script>window.__OM_SOURCE_PRODUCT__="opengame"</script><meta name="openmotion-runtime" content="cloud-diskless"><meta name="openmotion-auth" content="session" data-one-tap="0"><meta name="cloud-features" content="gameStudio"></head>');
  const browser = await chromium.launch({ executablePath: process.env.HYPERFRAMES_BROWSER_PATH || (process.platform === 'darwin'
    ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome'), headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'en-US', serviceWorkers: 'block' });
    const apiRequests = [];
    await context.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) return route.abort();
      const pathname = url.pathname;
      if (pathname === '/explore' || pathname === '/settings/subscription' || pathname === '/agent' || pathname === '/') {
        return route.fulfill({ contentType: 'text/html', body: html });
      }
      if (pathname.startsWith('/editor-assets/') || pathname.startsWith('/design-system/')) {
        const file = pathname.startsWith('/editor-assets/') ? new URL('.' + pathname, build)
          : new URL(pathname.slice('/design-system/'.length), designSystem);
        try {
          return route.fulfill({ contentType: contentTypes[path.extname(pathname)] || 'application/octet-stream', body: await readFile(file) });
        } catch { return route.fulfill({ status: 404 }); }
      }
      if (pathname.startsWith('/cloud-api/') || pathname.startsWith('/motion-api/')) {
        apiRequests.push({ pathname, headers: await request.allHeaders() });
      }
      const json = data => route.fulfill({ json: data });
      if (pathname === '/auth/upgrade-handoff') return route.fulfill({ body: 'Mock subscription handoff' });
      if (pathname === '/auth/session') return json({ authenticated: true });
      if (pathname.endsWith('/account/summary')) return json({ authenticated: true, authMode: 'oidc', user: { id: 'test-user', appUserId: 'usr_test' }, activeWorkspace: { id: 'test-workspace' }, billing: { plan: 'free' } });
      if (pathname.includes('/template-catalog')) return json({ items: [], total: 0, next: null, catalogVersion: 'test' });
      if (pathname.endsWith('/agent-runtimes')) return json({ deploymentMode: 'cloud', defaultRuntimeId: PILOT_RUNTIME_ID, localDirectAvailable: false, runtimes: [] });
      if (pathname.endsWith('/projects')) return json({ projects: [], sessions: [] });
      if (pathname.endsWith('/settings/agents')) return json({ agents: [] });
      if (pathname.endsWith('/super-agent/chats')) return json({ conversations: [] });
      if (pathname.endsWith('/games') || pathname.includes('/games/')) return json({ games: [], items: [], counts: {}, total: 0 });
      return json({});
    });
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date('2026-12-09T12:00:00Z'));
    await page.goto(origin + '/explore?od_bf_seen=1&' + incoming + '&access_token=not-attribution&unknown=not-attribution');
    // Explore currently uses the full-width campaign hero. The workspace rail
    // and top campaign banner are mounted on the Agent workspace.
    const hero = page.locator('a[href*="od_entry_source=explore_bf_hero"]').first();
    await hero.waitFor({ timeout: 15000 });
    assertAttribution(await hero.getAttribute('href'));
    await page.goto(origin + '/agent');
    const sidebar = page.locator('a[data-layout="sidebar"]');
    const banner = page.locator('a[href*="od_entry_source=bf_banner"]').first();
    await sidebar.waitFor({ timeout: 15000 });
    await banner.waitFor();
    assertAttribution(await sidebar.getAttribute('href'));
    assertAttribution(await banner.getAttribute('href'));

    // A direct settings navigation removes the query and reloads the app.
    await page.goto(origin + '/settings/subscription');
    const upgrade = page.getByRole('button', { name: 'Upgrade to Plus' }).first();
    await upgrade.waitFor();
    const popupPromise = context.waitForEvent('page');
    await upgrade.click();
    const popup = await popupPromise;
    await popup.waitForURL(origin + '/auth/upgrade-handoff?**');
    assertAttribution(popup.url());
    await popup.close();

    // Both real startup requests and API calls following a reload use the same context.
    await page.evaluate(() => Promise.all([
      fetch('/cloud-api/settings/agents'),
      fetch('/motion-api/account/summary'),
    ]));
    assert.ok(apiRequests.some(row => row.pathname.startsWith('/cloud-api/')));
    assert.ok(apiRequests.some(row => row.pathname.startsWith('/motion-api/')));
    for (const request of apiRequests) assert.equal(request.headers['x-tracking-context'], incoming.get('tracking_context'), request.pathname);
  } finally {
    await browser.close();
  }
});
