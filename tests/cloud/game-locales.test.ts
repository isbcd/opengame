import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, get as httpGet } from 'node:http';
import { buffer } from 'node:stream/consumers';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { gameLocaleFiles, gameLocaleHttp, readGameLocale } from '../../gateway/game-locales.ts';
import { buildGameLocales } from '../../packages/game/src/locales/plugin.ts';
import { createGameExternalRoutes } from '../../src/routes/games/external.ts';

function asset(text: string) {
  const sha256 = createHash('sha256').update(text).digest('hex');
  return { file: sha256 + '.json', sha256, bytes: Buffer.byteLength(text) };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'game-locales-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'packages/game/locale-assets');
  await mkdir(directory, { recursive: true });
  const body = JSON.stringify({ Play: 'Jouer' });
  const entry = asset(body);
  const path = join(directory, entry.file);
  await writeFile(path, body);
  await writeFile(join(directory, 'manifest.json'), JSON.stringify({ assets: [entry] }));
  return { root, directory, body, file: entry.file, path };
}

test('cloud and standalone serve the same anonymous immutable locale bytes', async t => {
  const { root, body, file } = await fixture(t);
  const router = createGameExternalRoutes(root);
  const server = createServer((req, res) => void gameLocaleHttp(res, req.url!.slice(1), root));
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  for (const get of [
    (name: string) => router.request('/locales/' + name),
    async (name: string) => {
      const request = httpGet({ host: '127.0.0.1', port: address.port, path: '/' + name });
      const [res] = await once(request, 'response');
      return new Response(new Uint8Array(await buffer(res)), { status: res.statusCode, headers: res.headers });
    },
  ]) {
    const response = await get(file);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.match(response.headers.get('content-type')!, /^application\/json/);
    assert.equal(await response.text(), body);
    const missing = await get('manifest.json');
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('cache-control'), 'no-store');
  }
  assert.equal((await router.request('/locales/' + file, { method: 'POST' })).status, 404);
  assert.equal((await router.request('/locales/..%2F' + file)).status, 404);
});

test('distribution and locale reads exclude stale files and reject invalid or missing assets', async t => {
  const { root, directory, path, file, body } = await fixture(t);
  const stale = asset('{}');
  await writeFile(join(directory, stale.file), '{}');
  assert.deepEqual(await gameLocaleFiles(root), ['manifest.json', file].map(name => 'packages/game/locale-assets/' + name));
  for (const name of [stale.file, '../' + file, '..\\' + file, 'manifest.json', file + '.bak']) {
    assert.equal(await readGameLocale(name, root), null);
  }
  await writeFile(path, body.replace('Jouer', 'other'));
  assert.equal(await readGameLocale(file, root), null);
  await rm(path);
  assert.equal(await readGameLocale(file, root), null);
  await writeFile(join(root, file), body);
  await symlink(join(root, file), path);
  assert.equal(await readGameLocale(file, root), null);
  await writeFile(join(directory, 'manifest.json'), 'invalid');
  await assert.rejects(gameLocaleFiles(root));
  assert.equal(await readGameLocale(file, root), null);
});

test('the release serves every pinned rollback digest alongside the current catalog', async t => {
  const root = await mkdtemp(join(tmpdir(), 'game-rollback-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'packages/game/locale-assets');
  buildGameLocales(directory);
  const archive = join(import.meta.dirname, '../../packages/game/locale-archive');
  const { digests } = JSON.parse(await readFile(join(archive, 'manifest.json'), 'utf8'));
  // Independent fingerprint of all sorted asset digests from 41f150701, including lazy and community packs.
  assert.equal(createHash('sha256').update(digests.join('\n')).digest('hex'),
    '3eb5ef92af6026cedcd98c786c5214ef7af56fd30a3e87d7d126ccb475ca9853');
  const { versions, assets } = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'));
  const router = createGameExternalRoutes(root);
  const get = (digest: string) => router.request('/locales/' + digest + '.json');
  const released = new Set<string>(assets.map((entry: { sha256: string }) => entry.sha256));
  for (const digest of digests) assert.ok(released.has(digest), digest);
  for (const digest of released) {
    const response = await get(digest);
    assert.equal(response.status, 200, digest);
    assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(createHash('sha256').update(new Uint8Array(await response.arrayBuffer())).digest('hex'), digest);
  }

  const old = '547ec6bfa9e3e0d4a79bbc258dfb66a85fad524d99aa90950a6944c0fecaaba0';
  assert.notEqual(versions['zh-CN'], old);
  const bytes = await readFile(join(archive, old + '.json'));
  assert.deepEqual(Buffer.from(await (await get(old)).arrayBuffer()), bytes);
  bytes[0] ^= 1;
  await writeFile(join(directory, old + '.json'), bytes);
  for (const digest of [old, '0'.repeat(64)]) {
    const response = await get(digest);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
});
