import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseHTMLContent } from '@hyperframes/core/compiler';
import { InMemoryVirtualProject, buildSubCompositionHtmlInMemory, bundlePreviewInMemory, sha256Hex } from '../../src/studio/index.ts';
import { buildProjectApiPath } from '../../studio/src/utils/projectRouting.ts';
import type { createStudioTestEnv } from './studio-diskless.test.ts';

export function registerPreviewMemoryCases(createEnv: typeof createStudioTestEnv) {
  it('shares versioned large scripts between interactive project and clip previews', async () => {
    const script = '/*' + 'v'.repeat(40 * 1024) + '*/window.vendorReady = true;';
    const sources = {
      'index.html': '<html><head><script src="vendor.js"></script></head><body></body></html>',
      'vendor.js': script,
      'compositions/clip.html': '<div data-composition-id="clip">Clip</div>',
    };
    const project = new InMemoryVirtualProject({
      projectId: 'fixture', projectName: 'Fixture', revision: 'a'.repeat(64), textContents: sources,
      files: Object.entries(sources).map(([path, content]) => ({
        path, blobScope: 'workspace', sha256: sha256Hex(content), sizeBytes: Buffer.byteLength(content),
        mimeType: path.endsWith('.js') ? 'text/javascript' : 'text/html', isText: true, updatedAt: new Date(),
      })),
    });
    const options = { baseHref: 'https://preview.example/authorized/', skipDeterministicFonts: true };
    const interactive = await bundlePreviewInMemory(project, { ...options, cacheProjectScripts: true });
    assert.ok(interactive);
    const pinned = options.baseHref + 'vendor.js?om-script=' + sha256Hex(script);
    assert.ok(interactive.includes(pinned));
    const clip = await buildSubCompositionHtmlInMemory(project, 'compositions/clip.html', { ...options, cacheProjectScripts: true });
    assert.ok(clip?.includes(pinned));
    assert.ok(!interactive.includes(script));
    assert.ok((await bundlePreviewInMemory(project, options))?.includes(script));
  });

  it('keeps versioned scene scripts in order between inline runs without copying their contents', async () => {
    const data = 'window.frames = [' + '12,'.repeat(16000) + '];';
    const sources = {
      'index.html': '<html><body><div data-composition-id="main"><div data-composition-id="clip" data-composition-src="scenes/clip.html"></div></div></body></html>',
      'scenes/clip.html': '<template><div data-composition-id="clip"></div><script>beforeFrames()</script><script src="../frames.js"></script><script>afterFrames()</script></template>',
      'frames.js': data,
    };
    const project = new InMemoryVirtualProject({
      projectId: 'scene', projectName: 'Scene', revision: 'a'.repeat(64), textContents: sources,
      files: Object.entries(sources).map(([path, content]) => ({
        path, blobScope: 'workspace', sha256: sha256Hex(content), sizeBytes: Buffer.byteLength(content),
        mimeType: path.endsWith('.js') ? 'text/javascript' : 'text/html', isText: true, updatedAt: new Date(),
      })),
    });
    const baseHref = 'https://preview.example/authorized/';
    const html = await bundlePreviewInMemory(project, { baseHref, cacheProjectScripts: true, skipDeterministicFonts: true });
    assert.ok(html);
    const scripts = Array.from(parseHTMLContent(html).querySelectorAll('script[data-hf-scene="clip"]'));
    assert.equal(scripts.length, 3);
    assert.ok(html.includes('data-hf-scene-no-swap'));
    assert.match(scripts[0].textContent!, /beforeFrames/);
    assert.equal(scripts[1].getAttribute('src'), baseHref + 'frames.js?om-script=' + sha256Hex(data));
    assert.equal(scripts[1].getAttribute('type'), 'text/hf-after-fonts');
    assert.match(scripts[2].textContent!, /afterFrames/);
    assert.ok(!html.includes(data));
  });

  it('keeps separate scripts when the combined source exceeds the syntax check budget', async () => {
    const chunk = '/*' + 'x'.repeat(160 * 1024) + '*/';
    const entry = '<html><body><script>' + chunk + 'first()</script><script>' + chunk + 'second()</script></body></html>';
    const project = new InMemoryVirtualProject({
      projectId: 'inline', projectName: 'Inline', revision: 'a'.repeat(64),
      textContents: { 'index.html': entry }, files: [],
    });
    const html = await bundlePreviewInMemory(project, { skipDeterministicFonts: true });
    assert.ok(html);
    const scripts = Array.from(parseHTMLContent(html).querySelectorAll('body script[type="text/hf-after-fonts"]'));
    assert.equal(scripts.length, 2);
    assert.ok(scripts[0].textContent?.includes('first()'));
    assert.ok(scripts[1].textContent?.includes('second()'));
  });

  it('reads only referenced blobs when a large project exceeds the preview prefetch budget', async t => {
    const env = createEnv();
    const { projectId } = await env.workspace.createProject(env.auth, {
      initialFiles: [
        { path: 'index.html', content: '<html><body><div data-composition-src="scene.html"></div></body></html>' },
        { path: 'scene.html', content: '<div data-composition-id="child">Ready</div>' },
        { path: 'unused.txt', content: 'unused' },
      ],
    });
    const rows = env.pgClient.tables.get('project_files')!.filter(file => file.project_id === projectId);
    const unused = rows.find(file => file.path === 'unused.txt')!;
    unused.size_bytes = 65 * 1024 * 1024;
    const reads = t.mock.method(env.files, 'readTextBlob');
    const response = await env.studioApp.request(buildProjectApiPath(projectId, '/preview'));
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Ready/);
    assert.equal(reads.mock.callCount(), 2);
    assert.ok(reads.mock.calls.every(call => call.arguments[2] !== unused.sha256));
  });

  it('restores repeated embedded images and rejects excessive expansion without caching the error', async () => {
    const env = createEnv();
    const src = 'data:image/png;base64,' + 'A'.repeat(128 * 1024);
    const { projectId } = await env.workspace.createProject(env.auth, {
      initialFiles: [
        { path: 'index.html', content: '<html><body>' + '<img src="' + src + '"><img src="' + src + '"></body></html>' },
      ],
    });
    const preview = () => env.studioApp.request(buildProjectApiPath(projectId, '/preview'));
    const row = env.pgClient.tables.get('project_files')!.find(file => file.project_id === projectId)!;
    const size = row.size_bytes;
    row.size_bytes = 193 * 1024 * 1024;
    const error = await preview();
    assert.equal(error.status, 413);
    assert.match(await error.text(), /192 MiB preview limit/);
    assert.equal(error.headers.get('cache-control'), 'no-store');
    row.size_bytes = size;
    const response = await preview();
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.equal(html.split(src).length, 3);
    assert.ok(!html.includes('omPreview'));
  });
}
