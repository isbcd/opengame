import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { test } from 'node:test';
import { createMergedSiteTestApp, createMergedSiteTestRuntime } from './merged-site-harness.ts';

test('the Studio runtime enables landing auto-send only by explicit configuration', async t => {
  const root = await createMergedSiteTestRuntime();
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const flag of [undefined, 'invalid', 'false', 'true']) {
    const app = createMergedSiteTestApp(root, { APP_LANDING_AUTO_SEND: flag });
    const res = await app.request('/agent');
    assert.equal(res.status, 200);
    assert.equal((await res.text()).includes('data-landing-auto-send="1"'), flag === 'true');
  }
});
