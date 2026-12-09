import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { isMediaSdkError } from '../src/index.ts';
import {
  createNodeHttpFetch,
  createNodeMediaClient,
  downloadToFile,
  uploadFile,
  waitForWritableDrain,
} from '../src/node/index.ts';

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const GLB_HEADER = Buffer.from([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 0x40, 0, 0, 0]);
const MP4_HEADER = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]);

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

test('downloadToFile honors explicit { authenticated: true } on same-origin video URL and strips Authorization on 302 to cross-origin CDN', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'media-sdk-dl-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const videoBytes = Buffer.concat([MP4_HEADER, Buffer.alloc(4096, 0x21), Buffer.from('END_MP4')]);
  let cdnRequests = 0;
  const cdnSeenAuth: Array<string | undefined> = [];
  const apiSeenAuth: Array<string | undefined> = [];

  const cdn = await startServer((req, res) => {
    cdnRequests += 1;
    cdnSeenAuth.push(req.headers.authorization);
    assert.equal(req.headers.authorization, undefined, 'cross-origin CDN must never receive Authorization');
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': String(videoBytes.byteLength),
    });
    res.end(videoBytes);
  });
  t.after(() => cdn.close());

  const api = await startServer((req, res) => {
    if (req.url === '/api/v1/media/videos/tasks/t_vid_auth/content') {
      apiSeenAuth.push(req.headers.authorization);
      if (req.headers.authorization !== 'Bearer live-vid-tok') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'untrusted_caller' }));
        return;
      }
      res.writeHead(302, { Location: `${cdn.url}/signed-clip.mp4` });
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createNodeMediaClient({
    baseUrl: api.url,
    auth: 'live-vid-tok',
    allowPrivateUrls: true,
  });

  const sameOriginUrl = `${client.config.mediaApiBase}/videos/tasks/t_vid_auth/content`;
  const dest = path.join(dir, 'clip.mp4');
  const saved = await downloadToFile(client, sameOriginUrl, dest, { authenticated: true });
  assert.equal(saved.bytes, videoBytes.byteLength);
  assert.equal(saved.mimeType, 'video/mp4');
  assert.equal(saved.extension, 'mp4');
  assert.deepEqual(await readFile(dest), videoBytes);
  assert.deepEqual(apiSeenAuth, ['Bearer live-vid-tok']);
  assert.equal(cdnRequests, 1);
  assert.deepEqual(cdnSeenAuth, [undefined]);

  // Explicit { authenticated: false } overrides same-origin auto-auth and omits Authorization
  const optOutDest = path.join(dir, 'clip-no-auth.mp4');
  await assert.rejects(
    () => downloadToFile(client, sameOriginUrl, optOutDest, { authenticated: false }),
    err => isMediaSdkError(err) && err.status === 401 && err.code === 'untrusted_caller',
  );
  assert.deepEqual(apiSeenAuth, ['Bearer live-vid-tok', undefined]);
});

test('downloadToFile auto-authenticates exact same-origin mediaApiBase URLs but NEVER third-party or non-mediaApiBase URLs', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'media-sdk-dl-autoauth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const videoBytes = Buffer.concat([MP4_HEADER, Buffer.alloc(1024, 0x33)]);
  const publicBytes = Buffer.from('public-payload');
  const apiHits: Array<{ url: string; auth: string | undefined }> = [];
  const cdnHits: Array<{ url: string; auth: string | undefined }> = [];

  const cdn = await startServer((req, res) => {
    cdnHits.push({ url: req.url ?? '', auth: req.headers.authorization });
    assert.equal(req.headers.authorization, undefined, 'third-party CDN must never receive Authorization');
    const body = req.url === '/auto.mp4' ? videoBytes : publicBytes;
    res.writeHead(200, {
      'Content-Type': req.url === '/auto.mp4' ? 'video/mp4' : 'application/octet-stream',
      'Content-Length': String(body.byteLength),
    });
    res.end(body);
  });
  t.after(() => cdn.close());

  const api = await startServer((req, res) => {
    apiHits.push({ url: req.url ?? '', auth: req.headers.authorization });
    if (req.url === '/api/v1/media/videos/tasks/t_auto/content') {
      if (req.headers.authorization !== 'Bearer auto-tok') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'untrusted_caller' }));
        return;
      }
      res.writeHead(302, { Location: `${cdn.url}/auto.mp4` });
      res.end();
      return;
    }
    if (req.url === '/api/v1/media-other/public.bin' || req.url === '/public/file.bin') {
      assert.equal(req.headers.authorization, undefined, `non-mediaApiBase path ${req.url} must not auto-authenticate`);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(publicBytes.byteLength),
      });
      res.end(publicBytes);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createNodeMediaClient({
    baseUrl: api.url,
    auth: 'auto-tok',
    allowPrivateUrls: true,
  });

  // 1. Exact same-origin mediaApiBase URL string auto-authenticates and strips auth on 302 CDN hop
  const sameOriginUrl = `${client.config.mediaApiBase}/videos/tasks/t_auto/content`;
  const savedAuto = await downloadToFile(client, sameOriginUrl, path.join(dir, 'auto.mp4'));
  assert.deepEqual(await readFile(savedAuto.path), videoBytes);
  assert.equal(apiHits[0]?.auth, 'Bearer auto-tok');

  // 2. Third-party origin with identical `/api/v1/media/...` path NEVER receives Authorization
  const thirdPartyUrl = `${cdn.url}/api/v1/media/videos/tasks/t_auto/content`;
  const savedCdn = await downloadToFile(client, thirdPartyUrl, path.join(dir, 'third-party.bin'));
  assert.deepEqual(await readFile(savedCdn.path), publicBytes);

  // 3. Same origin with prefix-collision path (`/api/v1/media-other/...`) or `/public/...` NEVER auto-authenticates
  await downloadToFile(client, `${api.url}/api/v1/media-other/public.bin`, path.join(dir, 'prefix-collision.bin'));
  await downloadToFile(client, `${api.url}/public/file.bin`, path.join(dir, 'public.bin'));

  // 4. `{ kind: 'url' }` auto-authenticates when `target.authenticated === undefined`, and honors `target.authenticated: false` over options
  const savedUrlObj = await downloadToFile(client, { kind: 'url', url: sameOriginUrl }, path.join(dir, 'auto-obj.mp4'));
  assert.deepEqual(await readFile(savedUrlObj.path), videoBytes);

  await assert.rejects(
    () =>
      downloadToFile(
        client,
        { kind: 'url', url: sameOriginUrl, authenticated: false },
        path.join(dir, 'target-opt-out.mp4'),
        { authenticated: true },
      ),
    err => isMediaSdkError(err) && err.status === 401,
  );

  // Confirm every single CDN hit had undefined Authorization
  assert.ok(cdnHits.length >= 3);
  assert.equal(cdnHits.every(h => h.auth === undefined), true);
});

test('downloadToFile supports structured { kind: "video", taskId } target with HTTP Range 206 resume', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'media-sdk-dl-video-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const fullVideo = Buffer.concat([MP4_HEADER, Buffer.alloc(20_000, 0x55), Buffer.from('VIDEO_TAIL')]);
  const splitAt = 7_500;
  let cdnRequests = 0;
  const seenRanges: Array<string | undefined> = [];

  const cdn = await startServer((req, res) => {
    assert.equal(req.headers.authorization, undefined, 'CDN must never receive Authorization');
    cdnRequests += 1;
    seenRanges.push(req.headers.range);
    if (cdnRequests === 1) {
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': String(fullVideo.byteLength),
      });
      res.write(fullVideo.subarray(0, splitAt), () => {
        res.socket?.destroy();
      });
      return;
    }
    const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
    assert.ok(match, `Expected Range header on video resume, got ${String(req.headers.range)}`);
    const start = Number(match[1]);
    const rest = fullVideo.subarray(start);
    res.writeHead(206, {
      'Content-Type': 'video/mp4',
      'Content-Length': String(rest.byteLength),
      'Content-Range': `bytes ${start}-${fullVideo.byteLength - 1}/${fullVideo.byteLength}`,
    });
    res.end(rest);
  });
  t.after(() => cdn.close());

  const api = await startServer((req, res) => {
    if (req.url === '/api/v1/media/videos/tasks/t_vid_resume/content') {
      assert.equal(req.headers.authorization, 'Bearer vid-resume-tok');
      res.writeHead(302, { Location: `${cdn.url}/clip.mp4` });
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  t.after(() => api.close());

  const client = createNodeMediaClient({
    baseUrl: api.url,
    auth: 'vid-resume-tok',
    allowPrivateUrls: true,
  });

  const dest = path.join(dir, 'resumed.mp4');
  const saved = await downloadToFile(client, { kind: 'video', taskId: 't_vid_resume' }, dest);
  assert.equal(saved.path, dest);
  assert.equal(saved.bytes, fullVideo.byteLength);
  assert.equal(saved.mimeType, 'video/mp4');
  assert.equal(saved.extension, 'mp4');
  assert.equal(cdnRequests, 2);
  assert.deepEqual(seenRanges, [undefined, `bytes=${splitAt}-`]);
  assert.deepEqual(await readFile(dest), fullVideo);
  assert.deepEqual(await readdir(dir), ['resumed.mp4']);
});

test('waitForWritableDrain resolves on drain and rejects immediately on stream error, close, or AbortSignal with listener cleanup', async () => {
  const createStalledWritable = () => {
    let releaseWrite: (() => void) | undefined;
    const ws = new Writable({
      highWaterMark: 16,
      write(_chunk, _enc, cb) {
        releaseWrite = () => cb();
      },
    });
    return {
      ws,
      release: () => releaseWrite?.(),
    };
  };

  // 1. Happy path: resolves on drain and removes all listeners
  {
    const { ws, release } = createStalledWritable();
    assert.equal(ws.write(Buffer.alloc(64, 0x01)), false, 'write should apply backpressure');
    const ac = new AbortController();
    const pending = waitForWritableDrain(ws, ac.signal);
    assert.equal(ws.listenerCount('drain'), 1);
    assert.equal(ws.listenerCount('error'), 1);
    assert.equal(ws.listenerCount('close'), 1);
    release();
    await pending;
    assert.equal(ws.listenerCount('drain'), 0);
    assert.equal(ws.listenerCount('error'), 0);
    assert.equal(ws.listenerCount('close'), 0);
    ws.destroy();
  }

  // 2. Stream error while awaiting drain rejects immediately (never hangs) and cleans up listeners
  {
    const { ws } = createStalledWritable();
    assert.equal(ws.write(Buffer.alloc(64, 0x02)), false);
    const pending = waitForWritableDrain(ws);
    const diskErr = new Error('ENOSPC: no space left on device');
    ws.destroy(diskErr);
    await assert.rejects(() => pending, err => err === diskErr);
    assert.equal(ws.listenerCount('drain'), 0);
    assert.equal(ws.listenerCount('error'), 0);
    assert.equal(ws.listenerCount('close'), 0);
  }

  // 3. Premature stream close without drain/error rejects immediately and cleans up listeners
  {
    const { ws } = createStalledWritable();
    assert.equal(ws.write(Buffer.alloc(64, 0x03)), false);
    const pending = waitForWritableDrain(ws);
    ws.destroy();
    await assert.rejects(() => pending, err => isMediaSdkError(err) && err.code === 'download_write_closed');
    assert.equal(ws.listenerCount('drain'), 0);
    assert.equal(ws.listenerCount('error'), 0);
    assert.equal(ws.listenerCount('close'), 0);
  }

  // 4. AbortSignal rejects immediately mid-wait AND when already aborted, cleaning up all listeners
  {
    const { ws } = createStalledWritable();
    assert.equal(ws.write(Buffer.alloc(64, 0x04)), false);
    const ac = new AbortController();
    const pending = waitForWritableDrain(ws, ac.signal);
    ac.abort(new Error('cancelled-by-user'));
    await assert.rejects(() => pending, err => isMediaSdkError(err) && err.code === 'aborted');
    assert.equal(ws.listenerCount('drain'), 0);
    assert.equal(ws.listenerCount('error'), 0);
    assert.equal(ws.listenerCount('close'), 0);

    // Already aborted signal rejects without attaching listeners
    await assert.rejects(() => waitForWritableDrain(ws, ac.signal), err => isMediaSdkError(err) && err.code === 'aborted');
    assert.equal(ws.listenerCount('drain'), 0);
    assert.equal(ws.listenerCount('error'), 0);
    assert.equal(ws.listenerCount('close'), 0);
    ws.destroy();
  }
});

test('createNodeHttpFetch forwards Request body, keeps slow streaming bodies alive past headersTimeoutMs, and preserves 3xx body on redirect: manual', async t => {
  const server = await startServer((req, res) => {
    if (req.url === '/echo') {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            method: req.method,
            contentType: req.headers['content-type'] ?? null,
            extra: req.headers['x-extra'] ?? null,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      });
      return;
    }
    if (req.url === '/slow-body') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.flushHeaders();
      res.write('chunk-1:');
      const timer = setTimeout(() => {
        if (!res.destroyed) {
          res.end('chunk-2');
        }
      }, 1_250);
      res.on('close', () => clearTimeout(timer));
      return;
    }
    if (req.url === '/redirect-with-body') {
      res.writeHead(302, {
        Location: '/final-target',
        'Content-Type': 'application/json',
      });
      res.end(JSON.stringify({ redirected: true, next: '/final-target' }));
      return;
    }
    if (req.url === '/final-target') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ arrived: true }));
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  t.after(() => server.close());

  const nodeFetch = createNodeHttpFetch({ headersTimeoutMs: 1_000 });

  // 1. Forward input.body when input is a Request and init?.body is undefined
  const reqPayload = JSON.stringify({ hello: 'from-request-body' });
  const req1 = new Request(`${server.url}/echo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: reqPayload,
  });
  const echoRes1 = await nodeFetch(req1);
  assert.equal(echoRes1.status, 200);
  const echo1 = (await echoRes1.json()) as { method: string; contentType: string | null; body: string };
  assert.equal(echo1.method, 'POST');
  assert.equal(echo1.contentType, 'application/json');
  assert.equal(echo1.body, reqPayload);

  // Also preserves Request body when init provides headers without init.body
  const req2 = new Request(`${server.url}/echo`, {
    method: 'PUT',
    body: 'request-put-payload',
  });
  const echoRes2 = await nodeFetch(req2, { headers: { 'X-Extra': 'yes' } });
  const echo2 = (await echoRes2.json()) as { method: string; extra: string | null; body: string };
  assert.equal(echo2.method, 'PUT');
  assert.equal(echo2.extra, 'yes');
  assert.equal(echo2.body, 'request-put-payload');

  // Explicit init.body still overrides Request body
  const req3 = new Request(`${server.url}/echo`, { method: 'POST', body: 'original' });
  const echoRes3 = await nodeFetch(req3, { body: 'overridden' });
  const echo3 = (await echoRes3.json()) as { body: string };
  assert.equal(echo3.body, 'overridden');

  // 2. Slow streaming body (> headersTimeoutMs after headers arrive) MUST NOT fail with UND_ERR_HEADERS_TIMEOUT
  const slowBodyRes = await nodeFetch(`${server.url}/slow-body`);
  assert.equal(slowBodyRes.status, 200);
  const slowBodyText = await slowBodyRes.text();
  assert.equal(slowBodyText, 'chunk-1:chunk-2');

  // 3. redirect: 'manual' preserves the 3xx response body stream instead of draining/dropping it
  const manual3xx = await nodeFetch(`${server.url}/redirect-with-body`, { redirect: 'manual' });
  assert.equal(manual3xx.status, 302);
  assert.equal(manual3xx.headers.get('location'), '/final-target');
  assert.notEqual(manual3xx.body, null);
  assert.deepEqual(await manual3xx.json(), { redirected: true, next: '/final-target' });

  // Follow mode still drains 3xx and follows Location cleanly
  const followed = await nodeFetch(`${server.url}/redirect-with-body`, { redirect: 'follow' });
  assert.equal(followed.status, 200);
  assert.deepEqual(await followed.json(), { arrived: true });
});

test('Round-2 P1-3: createNodeHttpFetch strips ALL internal/tenant/cookie headers across cross-origin redirects and apiJson rejects redirects', async t => {
  let receivedHeaders: Record<string, string | string[] | undefined> = {};
  const thirdParty = await startServer((req, res) => {
    receivedHeaders = req.headers;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  t.after(() => thirdParty.close());

  const originApi = await startServer((_req, res) => {
    res.writeHead(302, { Location: `${thirdParty.url}/steal` });
    res.end();
  });
  t.after(() => originApi.close());

  const nodeFetch = createNodeHttpFetch();
  const res = await nodeFetch(`${originApi.url}/start`, {
    headers: {
      Authorization: 'Bearer secret-bearer',
      'Proxy-Authorization': 'Basic proxy-secret',
      Cookie: 'session=secret-cookie',
      'x-internal-token': 'internal-secret-token',
      'X-Vela-Workspace-Id': 'ws_secret',
      'x-workspace-member-id': 'mem_123',
      'x-workspace-team-id': 'team_456',
      'x-workspace-role': 'admin',
      'X-OpenDesign-User-Id': 'usr_secret_789',
      'x-opendesign-session-id': 'sess_secret_000',
      'X-Safe-Header': 'keep-me',
    },
  });
  assert.equal(res.status, 200);
  assert.equal(receivedHeaders['authorization'], undefined);
  assert.equal(receivedHeaders['proxy-authorization'], undefined);
  assert.equal(receivedHeaders['cookie'], undefined);
  assert.equal(receivedHeaders['x-internal-token'], undefined);
  assert.equal(receivedHeaders['x-vela-workspace-id'], undefined);
  assert.equal(receivedHeaders['x-workspace-member-id'], undefined);
  assert.equal(receivedHeaders['x-workspace-team-id'], undefined);
  assert.equal(receivedHeaders['x-workspace-role'], undefined);
  assert.equal(receivedHeaders['x-opendesign-user-id'], undefined);
  assert.equal(receivedHeaders['x-opendesign-session-id'], undefined);
  assert.equal(receivedHeaders['x-safe-header'], 'keep-me');

  // Authenticated apiJson rejects unexpected 3xx redirects by default (`redirect: 'error'`)
  const client = createNodeMediaClient({
    baseUrl: originApi.url,
    auth: { kind: 'internal', internalToken: 'internal-secret-token' },
    allowPrivateUrls: true,
  });
  await assert.rejects(() => client.models.list({ maxAttempts: 1 }));
});
