import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { download, pinnedOptions, resolvePublicUrl } from '../server/cloud/workers/media/fetch.ts';
import { mediaConfig, withSandbox } from '../server/cloud/workers/media/runtime.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'lane-c-'));
  t.after(async () => {
    try { assert.deepEqual(await readdir(root), []); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  return mediaConfig({ TMPDIR: root, OPENTV_UPLOAD_MAX_BYTES: '5', OPENTV_WORKER_TMP_MAX_BYTES: '8' });
}

function response(statusCode: number, headers: Record<string, string>, chunks: string[] = []) {
  return Object.assign(Readable.from(chunks.map(chunk => Buffer.from(chunk))), { statusCode, headers }) as IncomingMessage;
}

test('public URL policy blocks special networks, encoded IPs, credentials and mixed DNS', async () => {
  for (const host of [
    '0.0.0.0', '127.0.0.1', '2130706433', '0x7f.1', '169.254.169.254', '10.0.0.1', '172.16.0.1',
    '172.31.255.255', '192.168.1.1', '100.64.0.1', '192.0.2.1', '198.18.1.2', '224.0.0.1', '255.255.255.255',
    '[::1]', '[::]', '[fc00::1]', '[fd00::1]', '[fe80::1]', '[ff02::1]', '[::ffff:127.0.0.1]',
    '[::ffff:808:808]', '[2002:7f00:1::]', '[2001:db8::1]', '[3fff::1]', 'localhost.', 'foo.internal',
    'user:pass@8.8.8.8', '8.8.8.8:22',
  ]) await assert.rejects(resolvePublicUrl('https://' + host + '/v.mp4'), host);
  await assert.rejects(resolvePublicUrl('file:///v.mp4'));
  await assert.rejects(resolvePublicUrl('https://media.invalid', (async () =>
    [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }])));
  assert.equal((await resolvePublicUrl('https://[2606:4700:4700::1111]/')).address, '2606:4700:4700::1111');
});

test('pin the validated socket address and revalidate absolute and relative redirects before connecting', async t => {
  const config = await fixture(t);
  const url = new URL('https://cdn.invalid:8443/video.mp4?key=sample');
  const opts = pinnedOptions(url, '8.8.8.8');
  assert.deepEqual(opts, { hostname: '8.8.8.8', port: '8443', headers: { Host: 'cdn.invalid:8443' },
    servername: 'cdn.invalid', agent: false, path: '/video.mp4?key=sample' });
  for (const location of ['http://127.0.0.1/', '//169.254.169.254/', 'https://10.0.0.1', 'http://[::1]', '/next']) {
    let resolutions = 0;
    let calls = 0;
    const resolver = (async () => [{ address: ++resolutions === 1 ? '8.8.8.8' : '10.0.0.1', family: 4 }]);
    await assert.rejects(withSandbox(config, s => download(s, url.href, 'video', true, async (_, address) => {
      calls++;
      assert.equal(address, '8.8.8.8');
      return response(302, { location });
    }, resolver)), { code: 'UNSAFE_URL' });
    assert.equal(calls, 1);
    assert.equal(resolutions, location === '/next' ? 2 : 1);
  }
  let hops = 0;
  await assert.rejects(withSandbox(config, s => download(s, 'https://8.8.8.8/', 'file', false, async () => {
    hops++;
    return response(307, { location: '/again' });
  })), /Too many/);
  assert.equal(hops, 6);
});

test('reject HTML, oversized or truncated transfers and release disk budget on all paths', async t => {
  const config = await fixture(t);
  const get = (res: IncomingMessage) => withSandbox(config, s =>
    download(s, 'https://8.8.8.8/v.mp4', 'source', true, async () => res));
  await assert.rejects(get(response(200, { 'content-type': 'text/html' })), /EXTERNAL_SITE_UNSUPPORTED/);
  await assert.rejects(get(response(200, { 'content-length': '6' })), /too large/);
  await assert.rejects(get(response(200, {}, ['123', '456'])), /too large/);
  await assert.rejects(get(response(200, { 'content-length': '4' }, ['123'])), /length/);
  await assert.rejects(withSandbox(config, async s => {
    await s.save('one', Readable.from([Buffer.from('12345')]));
    await s.save('two', Readable.from([Buffer.from('6789')]));
  }), /scratch/);
  assert.equal(config.disk.available, 8);
  assert.throws(() => mediaConfig({ OPENTV_FFMPEG_THREADS: '1 -i /etc/passwd' }));
});

test('a timed out child is reaped before the job directory is removed', async t => {
  const config = await fixture(t);
  config.timeout = 100;
  await assert.rejects(withSandbox(config, s => s.run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'])),
    { name: 'TimeoutError' });
});
