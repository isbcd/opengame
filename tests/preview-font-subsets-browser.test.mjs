import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';
import { chromium } from 'playwright';
import { preparePreviewFonts } from '../src/studio/engine/preview-font-budget.ts';

const url = 'https://fonts.googleapis.com/css2?family=Probe:wght@100;200;300;400;500;600;700;800;900&display=swap';
const stylesheet = Array.from({ length: 9 }, (_, weight) => Array.from({ length: 15 }, (_, subset) =>
  `@font-face { font-family: 'Probe'; font-style: normal; font-weight: ${(weight + 1) * 100};
    font-display: swap; src: url(https://fonts.gstatic.com/s/probe/${subset}.woff2) format('woff2');
    unicode-range: ${subset ? 'U+' + (0x6000 + subset).toString(16) : 'U+0000-00FF'}; }`).join('\n')).join('\n');

it('renders capture text identically with font network access blocked after embedding shared weights', async t => {
  const font = await readFile(new URL('../packages/design-system/fonts/AlbertSans-VariableFont_wght.woff2', import.meta.url));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const fetchImpl = async input => new Response(String(input).includes('googleapis') ? stylesheet : font);
  const padding = Array.from({ length: 200 }, (_, i) => String.fromCodePoint(0x6000 + i)).join('');
  for (const [source, reference] of Object.entries({
    link: `<link rel="stylesheet" href="${url}">`,
    import: `<style>@import url("${url}");</style>`,
    declaration: '',
  })) {
    const html = `<html><head>${reference}<style>body{font:400 32px Probe}</style></head>
      <body>Preview 400<script>document.body.append(' Dynamic ' + String.fromCodePoint(0x4e2d,0x6587))</script><!--${padding}--></body></html>`;
    const prepared = await preparePreviewFonts(html, fetchImpl, true);
    assert.ok(prepared.tags?.includes('data:font/woff2'));
    const capture = prepared.html.replace('</head>', () => prepared.tags + '</head>');
    const requests = [];
    async function render(document, offline) {
      const page = await browser.newPage({ viewport: { width: 500, height: 100 } });
      await page.route(/^https:/, route => {
        const href = route.request().url();
        if (offline) {
          requests.push(href);
          return route.abort();
        }
        return href.includes('googleapis')
          ? route.fulfill({ contentType: 'text/css', body: stylesheet })
          : route.fulfill({ contentType: 'font/woff2', body: font, headers: { 'Access-Control-Allow-Origin': '*' } });
      });
      await page.setContent(document);
      await page.evaluate(() => document.fonts.ready);
      const pixels = await page.screenshot();
      await page.close();
      return pixels;
    }
    const baseline = await render(html.replace('<head>', () => `<head><style>${stylesheet}</style>`), false);
    const offline = await render(capture, true);
    assert.deepEqual(requests, [], source);
    assert.ok(baseline.equals(offline), source);
  }
});
