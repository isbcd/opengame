import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { WriteStream } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { readProjectZip } from '../../shared/project-zip.ts';
import { runtimeEnv } from '../../shared/runtime-env.ts';
import { ArchiveBudget, withArchiveBudget } from '../../src/services/archive-budget.ts';
import { spoolUpload, withArchiveDirectory } from '../../src/services/archive-spool.ts';
import { buildProjectZip, readSpoolZip, uploadProjectZip } from '../../src/services/archive-zip.ts';

const previous = runtimeEnv.get('dataDir');
let root: string;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'archive-test-'));
  runtimeEnv.set('dataDir', root);
});
after(async () => {
  runtimeEnv.set('dataDir', previous);
  await rm(root, { recursive: true, force: true });
});

function body(data: Buffer, signal?: AbortSignal) {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(data.subarray(0, 3));
      controller.enqueue(data.subarray(3));
      controller.close();
    },
  });
  return new Request('http://localhost', { method: 'POST', body: stream, signal, duplex: 'half' } as RequestInit);
}

function unpack(request: Request, limit?: number) {
  return withArchiveBudget(() => withArchiveDirectory(async dir => {
    const { files } = await spoolUpload(request, dir, limit);
    return readSpoolZip(files[0].path);
  }), request.signal);
}

async function assertReleased() {
  assert.deepEqual(await readdir(root), []);
  await withArchiveBudget(async () => {}, AbortSignal.timeout(1000));
}

it('queues fairly, cancels disconnected waiters and returns a retryable timeout', async () => {
  const budget = new ArchiveBudget(10, 20);
  const blocker = Promise.withResolvers<void>();
  const owner = budget.run(10, undefined, () => blocker.promise);
  const controller = new AbortController();
  const waiting = budget.run(1, controller.signal, async () => assert.fail());
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  await assert.rejects(budget.run(10, undefined, async () => assert.fail()), {
    code: 'SERVICE_UNAVAILABLE', status: 503, retryable: true,
  });
  blocker.resolve();
  await owner;
  await budget.run(10, undefined, async () => {});
});

it('streams identical STORE bytes and hashes, including empty entries and UTF-8 names', async () => {
  const entries = new Map([['素材.png', Buffer.from([0, 1, 255])], ['index.html', Buffer.alloc(0)]]);
  const expected = buildProjectZip(entries);
  const result = await withArchiveBudget(() => uploadProjectZip(entries, async (stream, length) => {
    assert.equal(length, expected.length);
    assert.deepEqual(Buffer.concat(await stream.toArray()), expected);
  }));
  assert.equal(result.sha256, createHash('sha256').update(expected).digest('hex'));
  assert.deepEqual(await unpack(body(expected)), entries);
  await assertReleased();
});

it('decodes DEFLATE from multipart without including the envelope in the request digest', async () => {
  const raw = Buffer.from('source'.repeat(10000));
  const zip = buildProjectZip(new Map([['index.html', deflateRawSync(raw)]]));
  const central = zip.readUInt32LE(zip.length - 6);
  for (const offset of [0, central + 2]) {
    zip.writeUInt16LE(8, offset + 8);
    zip.writeUInt32LE(crc32(raw), offset + 14);
    zip.writeUInt32LE(raw.length, offset + 22);
  }
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(zip)]), '项目.zip');
  form.append('requestId', 'multipart');
  await withArchiveBudget(() => withArchiveDirectory(async dir => {
    const request = new Request('http://localhost', { method: 'POST', body: form });
    const { files, fields } = await spoolUpload(request, dir);
    assert.equal(files[0].name, '项目.zip');
    assert.equal(files[0].sha256, createHash('sha256').update(zip).digest('hex'));
    assert.equal(fields.get('requestId'), 'multipart');
    assert.deepEqual(await readSpoolZip(files[0].path), readProjectZip(zip));
  }));
  await assertReleased();
});

it('cleans up corrupt ZIPs and counts chunked bodies without Content-Length', async () => {
  const zip = buildProjectZip(new Map([['a', Buffer.from('data')]]));
  zip[31] ^= 1;
  await assert.rejects(unpack(body(zip)), /INVALID_PROJECT_ARCHIVE/);
  await assertReleased();
  await assert.rejects(unpack(body(zip), zip.length - 1), { status: 413 });
  await assertReleased();
});

it('releases storage and admission on client disconnect during a write', async () => {
  const controller = new AbortController();
  const input = new ReadableStream({
    pull(stream) {
      stream.enqueue(new Uint8Array(65536));
      setImmediate(() => controller.abort());
    },
  });
  const request = new Request('http://localhost', {
    method: 'POST', signal: controller.signal, body: input, duplex: 'half',
  } as RequestInit);
  await assert.rejects(unpack(request), { name: 'AbortError' });
  await assertReleased();
});

it('releases storage and admission on ENOSPC and failed object uploads', async t => {
  const write = t.mock.method(WriteStream.prototype, '_write', (_data: unknown, _encoding: unknown, cb: (e: Error) => void) => {
    cb(Object.assign(new Error('Disk full'), { code: 'ENOSPC' }));
  });
  await assert.rejects(unpack(new Request('http://localhost', { method: 'POST', body: 'data' })), { code: 'ENOSPC' });
  write.mock.restore();
  await assertReleased();
  await assert.rejects(withArchiveBudget(() => uploadProjectZip(new Map(), async () => {
    throw new Error('Storage unavailable');
  })), /Storage unavailable/);
  await assertReleased();
});

it('rejects interrupted multipart forms and cleans partially written files', async () => {
  const prefix = '--test\r\nContent-Disposition: form-data; name="file"; filename="project.zip"\r\n\r\n';
  const request = new Request('http://localhost', {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=test' },
    body: prefix + 'partial',
  });
  await assert.rejects(unpack(request));
  await assertReleased();
});
