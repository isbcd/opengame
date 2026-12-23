import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { capabilitiesPath, studioManifest } from '../../src/entrypoints/flow-capabilities.ts';
import { createMergedSiteTestApp, createMergedSiteTestRuntime } from './merged-site-harness.ts';

test('anonymous clients receive only the built Studio manifest or an explicit uncached error', async t => {
  const root = await createMergedSiteTestRuntime();
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'studio/build/flow-capabilities.json');
  const app = createMergedSiteTestApp(root);
  const get = async (status: number) => {
    const res = await app.request(capabilitiesPath);
    assert.equal(res.status, status);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.match(res.headers.get('content-type')!, /^application\/json/);
    return res.json();
  };
  const manifest = studioManifest('a'.repeat(40));
  assert.deepEqual(manifest, { schemaVersion: 1, site: 'studio', release: 'a'.repeat(40), capabilities: [] });
  for (const raw of [null, '{', '{}', JSON.stringify({ ...manifest, release: 'invalid' }),
    JSON.stringify({ ...manifest, capabilities: ['unpublished'] })]) {
    if (raw !== null) await writeFile(file, raw);
    assert.deepEqual(await get(503), { code: 'FLOW_CAPABILITIES_UNAVAILABLE' });
  }
  await writeFile(file, JSON.stringify({ ...manifest, private: true }));
  assert.deepEqual(await get(200), manifest);
});
