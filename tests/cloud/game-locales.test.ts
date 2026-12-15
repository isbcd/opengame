import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, get as httpGet } from 'node:http';
import { buffer } from 'node:stream/consumers';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { gameLocaleFiles, gameLocaleHttp, readGameLocale } from '../../gateway/game-locales.ts';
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
