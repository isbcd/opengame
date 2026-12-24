// Run with node tests/mcp-tabs-browser.mjs [local Studio origin].
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';

test('MCP sliding indicators track the selected tab across widths and themes', async t => {
  const browser = await chromium.launch({ channel: existsSync(chromium.executablePath()) ? undefined : 'chrome' });
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  const url = new URL('/mcp-setup?entry=workspace&host=codex', process.argv[2] ?? 'http://127.0.0.1:5173');
  await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  const dock = page.locator('.om-mcp-client-dock');
  await dock.waitFor();
  await page.evaluate(() => document.fonts.ready);
  for (const [width, theme] of [[1280, 'dark'], [640, 'paper']]) {
    await page.setViewportSize({ width, height: 850 });
    await page.locator('html').evaluate((root, value) => root.dataset.theme = value, theme);
    const tabs = dock.getByRole('tab');
    const count = await tabs.count();
    assert.ok(count >= 3);
    for (const i of [0, Math.floor(count / 2), count - 1]) {
      const tab = tabs.nth(i);
      await tab.click();
      await verifyAlignment(dock, tab);
    }
    await tabs.last().press('ArrowLeft');
    await verifyAlignment(dock, tabs.nth(count - 2));
  }
});

async function verifyAlignment(list, tab) {
  await tab.page().waitForFunction(element => element.getAttribute('aria-selected') === 'true', await tab.elementHandle(), { timeout: 3000 });
  await list.evaluate(async element => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.allSettled(element.getAnimations({ subtree: true }).filter(animation =>
      animation.effect?.getTiming().iterations !== Infinity
    ).map(animation => animation.finished));
  });
  const indicator = list.locator('[data-slot="tabs-indicator"]');
  assert.equal(await indicator.count(), 1);
  const target = await tab.boundingBox();
  const actual = await indicator.boundingBox();
  assert.ok(target && actual && target.width > 0 && target.height > 0);
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(Math.abs(actual[key] - target[key]) <= 1, `${key}: indicator ${actual[key]}, tab ${target[key]}`);
  }
}
