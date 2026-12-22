import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { isCloudError } from '../../src/contracts/errors.ts';
import { apiUrl } from '../../shared/api-paths.ts';
import { ARCHIVE_MANIFEST_NAME, buildProjectZip } from '../../src/services/project-archive-service.ts';
import { sha256Hex } from '../../src/studio/etag.ts';
import { createArchivesRouter } from '../../src/routes/archives.ts';
import { createLogger } from '../../src/infra/logger.ts';
import { InMemoryVirtualProject } from '../../src/studio/virtual-project-store.ts';
import type { createHarness as createFixture } from './version-optimistic-lock.test.ts';

export function registerArchiveImportCases(createHarness: typeof createFixture) {
  it('records separate archive phases and logs safe reasons for rejected uploads', async () => {
    const h = createHarness();
    const events: Array<Record<string, unknown>> = [];
    const app = createArchivesRouter({
      archives: h.archives,
      resolveAuth: () => ({ ...h.authA, scopes: ['projects:write'], effectiveWriteAccess: 'writable' }),
      logger: createLogger({ sink: (_, line) => events.push(JSON.parse(line)) }),
    });
    async function upload(bytes: Buffer, size = bytes.length) {
      const response = await app.request(apiUrl('project-archives/import?filename=private.zip'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip', 'Content-Length': String(size) },
        body: new Uint8Array(bytes),
      });
      assert.equal(events.length, 1);
      const event = events.pop()!;
      assert.equal(event.bodyBytes, size);
      assert.doesNotMatch(JSON.stringify(event), /private|Alice|index-private/);
      return { response, event };
    }
    const files = new Map([['index.html', Buffer.from('<html></html>')]]);
    const { response, event } = await upload(buildProjectZip(files));
    assert.equal(response.status, 201);
    assert.equal(event.fileCount, 1);
    assert.equal(event.expandedBytes, files.get('index.html')!.length);
    for (const key of ['receiveMs', 'hashMs', 'lookupMs', 'unzipMs', 'validateMs', 'createMs', 'storageMs']) {
      assert.ok(Number(event[key]) > 0, key);
    }
    const badPath = await upload(buildProjectZip(files.set('.index-private', Buffer.from(''))));
    assert.equal(badPath.response.status, 400);
    assert.equal(badPath.event.code, 'INVALID_PATH');
    assert.equal(badPath.event.phase, 'validate');
    assert.equal(badPath.event.message, 'Invalid project path.');
    const noEntry = await upload(buildProjectZip(new Map([
      [ARCHIVE_MANIFEST_NAME, Buffer.from(JSON.stringify({ projects: [{ folder: 'a', title: 'private project' }] }))],
    ])));
    assert.equal(noEntry.event.message, 'Missing required index.html.');
    assert.match((await noEntry.response.json()).error, /private project/);
    const badZip = await upload(Buffer.from('invalid'));
    assert.equal(badZip.event.phase, 'unzip');
    assert.equal(badZip.event.message, 'Invalid or unsupported ZIP.');
    const tooLarge = await upload(Buffer.from('x'), 500_000_001);
    assert.equal(tooLarge.response.status, 413);
    assert.equal(tooLarge.event.phase, 'receive');
    assert.equal(tooLarge.event.code, 'INVALID_ARGUMENT');
  });

  it('keeps import independent of render diagnostics and preserves composition parse failures', async () => {
    const h = createHarness();
    const upload = (html: string, sub = '') => h.archives.importProjects(h.authA, {
      requestId: randomUUID(),
      zipBytes: buildProjectZip(new Map([
        ['index.html', Buffer.from(html)],
        ['compositions/scene.html', Buffer.from(sub)],
      ])),
    });
    const host = '<div data-composition-src="compositions/scene.html"></div>';
    await assert.rejects(upload(host, '<!doctype html>'), { name: 'TypeError', message: /documentElement/ });
    await assert.rejects(upload('<div>'.repeat(10_000)), { name: 'RangeError', message: /call stack/i });
    assert.equal(h.storage.objects.size, 0);
    for (const html of [
      '', '\0binary', '<main><div><', '<style>{</style><script>let =</script>',
      '<div data-composition-id="root"></div>', '<img src="%EF%FF">', host,
    ]) {
      assert.equal((await upload(html)).imported.length, 1);
    }
    assert.equal((await upload('<html></html>', '<!doctype html>')).imported.length, 1);
  });

  it('checks every archive entry and project before claiming a receipt or uploading blobs', async () => {
    const h = createHarness();
    const html = Buffer.from('<html></html>');
    const manifest = Buffer.from(JSON.stringify({ projects: [{ folder: 'a', title: 'A' }, { folder: 'b', title: 'B' }] }));
    const multi = new Map([[ARCHIVE_MANIFEST_NAME, manifest], ['a/index.html', html]]);
    const index = new Map([['index.html', html]]);
    const corrupt = buildProjectZip(index);
    corrupt[40] ^= 1;
    const oversized = buildProjectZip(index);
    oversized.writeUInt32LE(500_000_001, 22);
    oversized.writeUInt32LE(500_000_001, oversized.readUInt32LE(oversized.length - 6) + 24);
    const invalid = /INVALID_PROJECT_ARCHIVE: Invalid or unsupported ZIP/;
    for (const [zipBytes, message] of [
      [Buffer.from('bad zip'), invalid], [corrupt, invalid],
      [buildProjectZip(new Map([['a.txt', html]])), /Archive does not contain any valid project with index.html/],
      [buildProjectZip(new Map(index).set('INDEX.html', html)), invalid],
      [buildProjectZip(new Map(index).set('../escape', html)), invalid],
      [oversized, /PROJECT_ARCHIVE_TOO_LARGE: Expanded content exceeds/],
      [buildProjectZip(multi), /Project "B" is missing required index.html/],
    ] as const) {
      await assert.rejects(h.archives.importProjects(h.authA, { requestId: randomUUID(), zipBytes }),
        (e: unknown) => isCloudError(e) && e.status === 400 && e.code === 'INVALID_ARGUMENT' && message.test(e.message));
    }
    assert.equal(h.storage.objects.size, 0);
    assert.equal(h.pgClient.rows('projects').length, 0);
    assert.equal(h.pgClient.rows('idempotency_receipts').length, 0);
    const result = await h.archives.importProjects(h.authA, {
      requestId: randomUUID(), zipBytes: buildProjectZip(multi.set('b/index.html', html)),
    });
    assert.deepEqual(result.imported.map(p => p.title), ['A', 'B']);
  });

  it('imports external scripts without building a virtual lint snapshot and replays the receipt', async (t) => {
    const h = createHarness();
    const listFiles = t.mock.method(InMemoryVirtualProject.prototype, 'listFiles');
    const script = Buffer.from('console.log(42)');
    const zipBytes = buildProjectZip(new Map([
      ['index.html', Buffer.from('<script src="lib.js"></script>')], ['lib.js', script],
    ]));
    const input = { requestId: randomUUID(), zipBytes };
    const result = await h.archives.importProjects(h.authA, input);
    assert.equal(listFiles.mock.callCount(), 0);
    assert.equal(result.totalFiles, 2);
    assert.ok([...h.storage.objects.keys()].some(key => key.endsWith(sha256Hex(script))));
    assert.equal((await h.archives.importProjects(h.authA, input)).replayed, true);
  });
}
