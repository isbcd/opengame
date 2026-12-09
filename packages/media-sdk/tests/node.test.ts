import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isMediaSdkError } from '../src/index.ts';
import {
  createNodeHttpFetch,
  createNodeMediaClient,
  downloadToFile,
  uploadFile,
} from '../src/node/index.ts';

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const GLB_HEADER = Buffer.from([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 0x40, 0, 0, 0]);

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

test('createNodeHttpFetch supports streaming, AbortSignal, redirect=manual/error, and custom headersTimeoutMs', async t => {
  const server = await startServer((req, res) => {
    if (req.url === '/slow') {
      setTimeout(() => {
        if (!res.destroyed) {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true }));
        }
      }, 1500);
      return;
    }
    if (req.url === '/redirect') {
      res.statusCode = 302;
      res.setHeader('Location', '/target');
      res.end();
      return;
    }
    if (req.url === '/target') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ auth: req.headers.authorization ?? null }));
      return;
    }
    res.statusCode = 200;
    res.end('ok');
  });
  t.after(() => server.close());

  const fastTimeoutFetch = createNodeHttpFetch({ headersTimeoutMs: 1000 });
  await assert.rejects(
    () => fastTimeoutFetch(`${server.url}/slow`),
    (err: unknown) => Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'UND_ERR_HEADERS_TIMEOUT'),
  );

  // AbortSignal cancels an in-flight request immediately
  const normalFetch = createNodeHttpFetch({ headersTimeoutMs: 30_000 });
  const ac = new AbortController();
  const pending = normalFetch(`${server.url}/slow`, { signal: ac.signal });
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(() => pending, (err: unknown) => err instanceof Error && err.name === 'AbortError');

  // redirect: 'manual' returns raw 302
  const manual = await normalFetch(`${server.url}/redirect`, { redirect: 'manual' });
  assert.equal(manual.status, 302);
  assert.equal(manual.headers.get('location'), '/target');

  // redirect: 'error' rejects
  await assert.rejects(() => normalFetch(`${server.url}/redirect`, { redirect: 'error' }), TypeError);
});

test('uploadFile verifies disk file and uploads cleanly through createNodeMediaClient', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'media-sdk-upload-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pngPayload = Buffer.concat([PNG_HEADER, Buffer.alloc(128, 0xab)]);
  const imgFile = path.join(dir, 'hero.png');
  await writeFile(imgFile, pngPayload);

  let receivedPutBytes = Buffer.alloc(0);
  const storage = await startServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      receivedPutBytes = Buffer.concat(chunks);
      assert.equal(req.headers.authorization, undefined);
      res.statusCode = 200;
      res.end();
    });
  });
  t.after(() => storage.close());

  const api = await startServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      if (req.url === '/api/v1/media/uploads' && req.method === 'POST') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { size_bytes: number; mime_type: string };
        assert.equal(body.size_bytes, pngPayload.byteLength);
        assert.equal(body.mime_type, 'image/png');
        res.statusCode = 201;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ asset_id: 'ma_file_1', upload_url: `${storage.url}/put`, upload_expires_in_seconds: 300 }));
        return;
      }
      if (req.url === '/api/v1/media/uploads/ma_file_1/commit' && req.method === 'POST') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: 'ready' }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  t.after(() => api.close());

  const client = createNodeMediaClient({
    baseUrl: api.url,
    auth: 'node-token',
    allowPrivateUrls: true,
    idempotentRetries: true,
  });

  const uploaded = await uploadFile(client, imgFile);
  assert.equal(uploaded.assetId, 'ma_file_1');
  assert.equal(uploaded.bytes, pngPayload.byteLength);
  assert.equal(uploaded.mimeType, 'image/png');
  assert.deepEqual(receivedPutBytes, pngPayload);

  // Rejects directory path cleanly
  await assert.rejects(() => uploadFile(client, dir), err => isMediaSdkError(err) && err.code === 'invalid_request');
});

test('downloadToFile performs atomic write with HTTP Range 206 resume after mid-stream drop and cleans up .part on 410', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'media-sdk-dl-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fullPayload = Buffer.concat([GLB_HEADER, Buffer.alloc(16_384, 0x42), Buffer.from('END_OF_GLB')]);
  const splitAt = 6_000;
  let cdnRequests = 0;
  const seenRanges: Array<string | undefined> = [];

  const cdn = await startServer((req, res) => {
    assert.equal(req.headers.authorization, undefined, 'CDN must never receive Authorization');
    cdnRequests += 1;
    const range = req.headers.range;
    seenRanges.push(range);
    if (cdnRequests === 1) {
      // Send only first slice and abruptly drop TCP connection mid-stream while claiming full Content-Length!
      res.writeHead(200, {
        'Content-Type': 'model/gltf-binary',
        'Content-Length': String(fullPayload.byteLength),
      });
      res.write(fullPayload.subarray(0, splitAt), () => {
        res.socket?.destroy();
      });
      return;
    }
    const match = /^bytes=(\d+)-$/.exec(range ?? '');
    assert.ok(match, `Expected Range header on resume, got ${String(range)}`);
    const start = Number(match[1]);
    const rest = fullPayload.subarray(start);
    res.writeHead(206, {
      'Content-Type': 'model/gltf-binary',
      'Content-Length': String(rest.byteLength),
      'Content-Range': `bytes ${start}-${fullPayload.byteLength - 1}/${fullPayload.byteLength}`,
    });
    res.end(rest);
  });
  t.after(() => cdn.close());

  const api = await startServer((req, res) => {
    if (req.url === '/api/v1/media/3d/tasks/t_glb/content?artifact=mesh.glb') {
      assert.equal(req.headers.authorization, 'Bearer node-tok');
      res.statusCode = 302;
      res.setHeader('Location', `${cdn.url}/mesh.glb`);
      res.end();
      return;
    }
    if (req.url === '/api/v1/media/videos/tasks/t_gone/content') {
      res.statusCode = 410;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'video_content_expired' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createNodeMediaClient({
    baseUrl: api.url,
    auth: 'node-tok',
    allowPrivateUrls: true,
  });

  const dest = path.join(dir, 'nested', 'hero.glb');
  const saved = await downloadToFile(client, { kind: '3d', taskId: 't_glb', artifact: 'mesh.glb' }, dest);
  assert.equal(saved.path, dest);
  assert.equal(saved.bytes, fullPayload.byteLength);
  assert.equal(saved.mimeType, 'model/gltf-binary');
  assert.equal(saved.extension, 'glb');
  assert.equal(cdnRequests, 2, 'should resume once via HTTP Range');
  assert.deepEqual(seenRanges, [undefined, `bytes=${splitAt}-`]);

  const diskBytes = await readFile(dest);
  assert.deepEqual(diskBytes, fullPayload);

  // Ensure no leftover .part files exist
  const files = await readdir(path.dirname(dest));
  assert.deepEqual(files, ['hero.glb']);

  // Terminal 410 cleans up .part file and fails without looping
  const expiredDest = path.join(dir, 'expired.mp4');
  await assert.rejects(
    () => downloadToFile(client, { kind: 'video', taskId: 't_gone' }, expiredDest),
    err => isMediaSdkError(err) && err.status === 410 && err.remoteTerminal === true,
  );
  const topFiles = await readdir(dir);
  assert.equal(topFiles.some(f => f.includes('.part-')), false);
});
