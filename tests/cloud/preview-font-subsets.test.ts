import assert from 'node:assert/strict';
import { it } from 'node:test';
import { PreviewDocumentCache } from '../../src/studio/engine/preview-document-cache.ts';
import { bundlePreviewInMemory } from '../../src/studio/engine/preview-bundler.ts';
import { InMemoryVirtualProject } from '../../src/studio/virtual-project-store.ts';

const longText = Array.from({ length: 210 }, (_, i) => String.fromCodePoint(0x6000 + i)).join('');
function project(text: string, family = 'Subset Probe') {
  const html = `<html><head><style>body { font-family: "${family}"; }</style></head>
    <body>${longText}${text}</body></html>`;
  return new InMemoryVirtualProject({
    projectId: 'probe', projectName: 'Probe', revision: 'a'.repeat(64), textContents: { 'index.html': html },
    files: [{ path: 'index.html', blobScope: 'workspace', sha256: 'a'.repeat(64),
      sizeBytes: Buffer.byteLength(html), mimeType: 'text/html', isText: true, updatedAt: new Date() }],
  });
}

function face(id: number, family = 'Subset Probe') {
  return `@font-face {font-family: '${family}'; font-style: normal; font-weight: 400;
    src: url(https://fonts.gstatic.com/s/probe/${id}.woff2) format('woff2');
    unicode-range: U+${(0x6000 + id).toString(16)};}`;
}

it('leaves large Google stylesheets to the browser and coalesces preview builds', async () => {
  const cache = new PreviewDocumentCache();
  const link = '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Subset+Probe">';
  const css = Array.from({ length: 909 }, (_, i) => face(i)).join('\n');
  let builds = 0;
  let downloads = 0;
  const build = async () => {
    builds++;
    const html = await bundlePreviewInMemory(project(link), {
      bridgeOrigin: 'https://preview.test',
      fetchImpl: async input => {
        if (String(input).startsWith('https://fonts.googleapis.com/')) return new Response(css);
        downloads++;
        return new Response('woff2');
      },
    });
    assert.ok(html);
    return { html, revision: 'a', templateBase: '/' };
  };
  const [doc] = await Promise.all(Array.from({ length: 4 }, () => cache.get('probe', 'a', build)));
  assert.equal(builds, 1);
  assert.equal(downloads, 0);
  assert.ok(doc);
  assert.ok(doc.html.includes('https://fonts.googleapis.com/css2?family=Subset+Probe'));
  assert.ok(!doc.html.includes('data:font/woff2;base64,'));
  assert.equal(await cache.get('probe', 'a', build), doc);
  assert.equal(builds, 1);
});

it('adds a stylesheet for same-origin previews without a link and embeds shared weights once for capture', async () => {
  const css = Array.from({ length: 150 }, (_, i) => face(i % 30).replace('weight: 400', `weight: ${100 + 100 * Math.floor(i / 30)}`)).join('\n');
  let downloads = 0;
  const fetchImpl: typeof fetch = async input => {
    if (String(input).startsWith('https://fonts.googleapis.com/')) return new Response(css);
    downloads++;
    return new Response('woff2');
  };
  const preview = await bundlePreviewInMemory(project(''), { fetchImpl });
  assert.ok(preview?.includes('https://fonts.googleapis.com/css2?family=Subset%20Probe'));
  assert.equal(downloads, 0);
  const capture = await bundlePreviewInMemory(project(''), { fetchImpl, capture: true });
  assert.equal(downloads, 30);
  assert.equal(capture?.match(/data:font\/woff2;base64,/g)?.length, 30);
  assert.equal(capture?.match(/font-weight: 100 500/g)?.length, 30);
});
