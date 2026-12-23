// Run after build:studio with node --test tests/studio-optional-chunks-browser.mjs.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { LEGACY_STORAGE_NAMESPACE } from '../shared/product-identity.ts';

const build = new URL('../studio/build/', import.meta.url);
const origin = 'https://studio.test';

const assets = new URL('editor-assets/', build);
const files = await readdir(assets);
async function integrationChunk() {
  for (const file of files.filter(name => name.endsWith('.js.map'))) {
    const map = JSON.parse(await readFile(new URL(file, assets), 'utf8'));
    if (map.sources.some(source => source.endsWith('/shared/integration.ts'))) {
      assert.ok(files.includes(map.file));
      return '/editor-assets/' + map.file;
    }
  }
  assert.fail('No built chunk contains shared/integration.ts');
}
const guide = await integrationChunk();

// Each number is the count of failed responses for [shared grid, page].
const styles = {
  healthy: [0, 0], recover: [0, 1], grid: [1, 0], both: [1, 1],
  persistent: [0, 2], gridPersistent: [2, 0], partial: [1, 2], reverse: [2, 1], unavailable: [2, 2],
  shared: [1, 1], pending: [1, 1],
};
for (const scenario of ['motion', 'templates', 'game', ...Object.keys(styles)]) {
  const motion = scenario === 'motion';
  const cloud = scenario !== 'game';
  const stylesheet = styles[scenario];
  const attempts = [0, 0];
  test(stylesheet ? `MCP stylesheet failure on hover: ${scenario}` : cloud ? `${scenario} does not fetch the full integration guide over an active draft` : 'Game retries the offline catalog without losing the Agent draft', async () => {
    const browser = await chromium.launch({ headless: true });
    const gate = Promise.withResolvers();
    try {
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(10_000);
      const runtime = cloud ? `<meta name="${LEGACY_STORAGE_NAMESPACE}-runtime" content="cloud-diskless"><meta name="${LEGACY_STORAGE_NAMESPACE}-auth" content="guest">` : '';
      const html = (await readFile(new URL('index.html', build), 'utf8')).replace('<head>',
        '<head><meta name="cloud-features" content="gameStudio,designStudio">' + runtime);
      const blocked = path => cloud ? path === guide : /\/gameBundledCatalog-.*\.js$/.test(path);
      const requests = [];
      let documents = 0;
      let armed = false;
      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin || url.pathname.includes('/auth/login')) return route.abort();
        if (route.request().isNavigationRequest()) {
          documents++;
          return route.fulfill({ contentType: 'text/html', body: html });
        }
        const style = url.pathname.match(/\/Mcp(ClientGrid|ConnectionPage)-.*\.css$/);
        if (stylesheet && style) {
          const index = Number(style[1] === 'ConnectionPage');
          const count = ++attempts[index];
          if (scenario === 'pending' && index === 1 && count === 1) await gate.promise;
          if (count <= stylesheet[index]) return route.fulfill({ status: 503, body: 'Unavailable' });
        } else if (!stylesheet && (armed || cloud) && blocked(url.pathname)) {
          requests.push(url.href);
          if (!cloud && requests.length === 1) {
            await gate.promise;
            return route.fulfill({ status: 404, body: 'gone' });
          }
        }
        if (/^\/(editor-assets|design-system|icons)\//.test(url.pathname)) {
          const root = url.pathname.startsWith('/design-system/') ? new URL('../packages/', import.meta.url) : build;
          return route.fulfill({ path: fileURLToPath(new URL(url.pathname.slice(1), root)) });
        }
        return route.fulfill({ json: { authenticated: false, mode: cloud ? 'cloud-diskless' : 'local', diskless: cloud,
          projects: [], games: [], agents: [], runtimes: [], tokens: [], preferences: {}, conversations: [], counts: {}, items: [], total: 0 } });
      });
      await page.goto(origin + '/agent', { waitUntil: 'commit' });
      const editor = page.locator('.om-sa-composer-editor:visible').first();
      await editor.waitFor();
      await page.waitForLoadState('networkidle');
      const close = page.getByLabel('Close Year-End Sale popup');
      if (await close.isVisible()) await close.click();
      await page.keyboard.press('Escape');
      const draft = motion ? 'new-motion-draft' : 'draft-game';
      if (!motion) await editor.fill(draft);
      armed = true;
      if (stylesheet) {
        const mcp = page.getByText('MCP', { exact: true }).first();
        const grid = page.waitForResponse(response => /McpClientGrid-.*\.css$/.test(response.url()));
        const privateRequest = page.waitForRequest(request => /McpConnectionPage-.*\.css$/.test(request.url()));
        await mcp.hover();
        await Promise.all([grid, privateRequest]);
        if (scenario !== 'pending') await page.waitForLoadState('networkidle');
        assert.deepEqual(attempts, [1, 1]);
        assert.equal(documents, 1);
        assert.equal(await editor.innerText(), draft);
        if (scenario === 'shared') {
          // Plugins consumes the grid, but must not retry MCP's private stylesheet.
          await page.evaluate(() => {
            history.pushState(null, '', '/plugins');
            history.pushState(null, '', '/agent');
            history.back();
          });
          await page.locator('.om-plugins-page').waitFor();
          assert.deepEqual(attempts, [2, 1]);
          await page.goBack();
          await editor.waitFor();
        }
        await mcp.click();
        gate.resolve();
        await page.locator('.om-mcp-page, .om-empty[role=alert]').first().waitFor();
        await page.waitForLoadState('networkidle');
        assert.deepEqual(attempts, stylesheet.map(count => count ? 2 : 1));
        assert.equal(documents, 1);
        if (stylesheet.includes(2)) {
          assert.equal(await page.getByRole('button', { name: 'Retry', exact: true }).count(), 1);
          assert.equal(await page.locator('.om-mcp-page').count(), 0);
        } else {
          assert.equal(await page.locator('.om-mcp-page').evaluate(node => getComputedStyle(node).overflowY), 'auto');
          assert.equal(await page.locator('.om-mcp-content').first().evaluate(node => getComputedStyle(node).paddingLeft), '36px');
        }
        return;
      }
      if (motion) {
        await page.getByText('Motion Studio', { exact: true }).first().click();
        await page.getByText('Direct an editable Motion film', { exact: true }).first().waitFor();
        await editor.fill(draft);
      } else if (cloud) {
        gate.resolve();
        await page.evaluate(() => {
          history.pushState(null, '', '/agent?templates=1');
          history.pushState(null, '', '/agent');
          history.back();
        });
        await page.getByText('No templates available yet.', { exact: true }).first().waitFor();
        assert.equal(documents, 1);
        assert.equal(requests.length, 0);
        return;
      } else {
        await page.locator('[data-tab-id=game]').first().click();
      }
      assert.equal(await editor.innerText(), draft);
      gate.resolve();
      // Allow a late preload rejection and the deferred reload handler to settle.
      await page.waitForTimeout(1000);
      await page.waitForLoadState('networkidle');
      assert.equal(documents, 1);
      assert.equal(await editor.innerText(), draft);
      if (cloud) assert.equal(requests.length, 0);
      else assert.equal(new Set(requests).size, 2, 'retry must bypass the failed module URL');
    } finally {
      gate.resolve();
      await browser.close();
    }
  });
}
