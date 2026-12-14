import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { build } from 'vite';
import { buildStandardSdkModulesSnippet } from '../../../../../packages/opengame-sdk/src/bridges/common.ts';
import { buildPlaygamaOpenGameBridgeScript } from '../../../../../shared/game-sdk/playgama-bridge.ts';
import { buildOpenPaaSBridgeScript } from '../../../../../shared/game-sdk/openpaas-bridge.ts';
import { buildMiniGameBridgeScript } from '../../../../../shared/game-sdk/minigame-bridge.ts';
import { gamePublishingAssetsPlugin } from './publishingAssets.ts';

const root = resolve(import.meta.dirname, '../../..');
const store = resolve(root, '../../studio/src/super-agent/gamePublish/gamePublishStore.ts');
const prefix = '\0virtual:game-publishing/';

function* combinations(values) {
  const entries = Object.entries(values);
  for (let mask = 0; mask < 2 ** entries.length; mask++) {
    yield Object.fromEntries(entries.filter((_, index) => mask & (1 << index)));
  }
}

test('mounted export bridges produce the original bytes across channel option combinations', async t => {
  const directory = mkdtempSync(resolve(root, '.game-bridges-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const entry = resolve(directory, 'entry.ts');
  writeFileSync(entry, `
    export { buildStandardSdkModulesSnippet } from '../../opengame-sdk/src/bridges/common.ts';
    export { buildMiniGameBridgeScript } from '../../../shared/game-sdk/minigame-bridge.ts';
    export { buildOpenPaaSBridgeScript } from '../../../shared/game-sdk/openpaas-bridge.ts';
    export { buildPlaygamaOpenGameBridgeScript } from '../../../shared/game-sdk/playgama-bridge.ts';
  `);
  const assets = new Map();
  const server = createServer((req, res) => {
    const data = assets.get(req.url.slice(1));
    if (!data) res.writeHead(404);
    res.end(data);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const [bundle] = await build({
    root, configFile: false, logLevel: 'silent',
    plugins: [{
      name: 'fixture:asset-origin', enforce: 'pre',
      resolveFileUrl({ moduleId, fileName }) {
        if (moduleId.startsWith(prefix)) return JSON.stringify(origin + '/' + fileName);
      },
    }, gamePublishingAssetsPlugin()],
    build: { write: false, lib: { entry, formats: ['es'], fileName: () => 'channel.mjs' } },
  });
  for (const output of bundle.output) {
    if (output.type === 'asset') {
      assert.match(output.fileName, /^publishing\/\w+-[a-f0-9]{16}\.json$/);
      assets.set(output.fileName, output.source);
    } else {
      assert.doesNotMatch(output.code, /\b(?:localStorage|sessionStorage)\b/);
      writeFileSync(resolve(directory, output.fileName), output.code);
    }
  }
  assert.equal(assets.size, 2);
  const mounted = await import(pathToFileURL(resolve(directory, 'channel.mjs')));
  const gameId = 'test-世界-</script>';
  const placements = [{ id: 'pause', kind: 'interstitial', minIntervalSec: 40 }];
  const adOptions = {
    placements, units: { pause: 'id' }, defaultRewardedUnitId: 'reward',
    defaultInterstitialUnitId: 'interstitial', defaultBannerUnitId: 'banner',
  };
  function compare(original, ...args) {
    const actual = mounted[original.name](...args);
    const expected = original(...args);
    assert.ok(Buffer.from(actual).equals(Buffer.from(expected)), original.name + ' ' + JSON.stringify(args));
  }
  for (const args of combinations({ gameId, placements, storageNamespace: 'custom:', initTimeoutMs: 100, showTimeoutMs: 500 })) {
    compare(buildPlaygamaOpenGameBridgeScript, args);
  }
  for (const args of combinations({ ...adOptions, minLoadIntervalMs: 30, errorCooldownMs: 50 })) {
    compare(buildOpenPaaSBridgeScript, args);
  }
  for (const platform of ['wechat', 'douyin']) {
    for (const args of combinations({ ...adOptions, gameId, namespace: 'sample:', noFillCooldownMs: 0, loadTimeoutMs: 10, showTimeoutMs: 900 })) {
      compare(buildMiniGameBridgeScript, { platform, ...args });
    }
  }
  for (const channel of ['openpaas', 'playgama', 'wechat', 'douyin', 'web']) {
    for (const transport of ['noop', 'tracert', 'playgama', 'minigame', 'mock']) {
      const analytics = {
        transport, gameId, channel, scopeId: 'scope', publicationId: 'publication', publishVersion: '2',
        endpoint: '/events', spmA: 42, environment: 'test', enabled: false,
        captureRuntimeErrors: true, exposeTestHook: true,
      };
      for (const args of combinations({ namespace: 'custom:', preserveExisting: true, analytics })) {
        compare(buildStandardSdkModulesSnippet, channel, args);
      }
      if (channel === 'playgama' && transport === 'playgama') {
        for (const variant of combinations(analytics)) {
          compare(buildStandardSdkModulesSnippet, channel, { analytics: variant });
        }
      }
    }
  }
});

test('publishing instructions are non-executable assets relative to the importing chunk', async () => {
  const [bundle] = await build({
    root, configFile: false, logLevel: 'silent', plugins: [gamePublishingAssetsPlugin()],
    build: { write: false, lib: { entry: store, formats: ['es'], fileName: () => 'store.mjs' },
      rolldownOptions: { external: (id, importer) => importer === store && !id.startsWith('virtual:game-publishing/') },
    },
  });
  const files = bundle.output.filter(file => file.type === 'asset');
  assert.equal(files.length, 1);
  const [constraints, guide] = JSON.parse(files[0].source);
  const original = ts.createSourceFile(store, readFileSync(store, 'utf8'), ts.ScriptTarget.Latest);
  const instructions = [];
  function visit(node) {
    if (ts.isStringLiteral(node) && node.text.startsWith('Platform constraints:')) instructions.push(node.text);
    ts.forEachChild(node, visit);
  }
  visit(original);
  assert.deepEqual(instructions, [constraints]);
  assert.equal(guide, readFileSync(resolve(root, '../../skills/openmotion-game/references/openpaas-runtime3-port.md'), 'utf8'));
  for (const chunk of bundle.output.filter(file => file.type === 'chunk')) {
    assert.doesNotMatch(chunk.code, /\blocalStorage\b/);
    assert.match(chunk.code, /new URL\(.*publishing\/.*import\.meta\.url/);
  }
});

test('publishing data compilation rejects missing targets and changed interpolation order', () => {
  const plugin = gamePublishingAssetsPlugin();
  const path = resolve(root, '../opengame-sdk/src/bridges/common.ts');
  assert.throws(() => plugin.transform('', path), /source shape changed/);
  assert.throws(() => plugin.transform('export function buildStandardSdkModulesSnippet(){return `x${hostJson}`}', path), /source shape changed/);
  const swapped = "export function buildStandardSdkModulesSnippet(){return `${storagePrefixJson}${hostJson}${preserveExisting ? 'true' : 'false'}${buildReadOrInitSdkGlobalSnippet('targetHost', 'bridge')}${analyticsConfigJson}${OPENGAME_SDK_VERSION}${OPENGAME_SDK_VERSION}${buildInstallSdkGlobalsSnippet('targetHost', 'bridge')}`}";
  assert.throws(() => plugin.transform(swapped, path), /source shape changed/);
  assert.throws(() => plugin.transform('function buildXiaohongshuSkillInstructions() {}', store), /source shape changed/);
  assert.equal(plugin.transform('export const untouched = true', resolve(root, 'src/App.tsx')), undefined);
});
