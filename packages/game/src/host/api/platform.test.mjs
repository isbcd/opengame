import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createRuntimeConfig } from './config.ts';
import { applyPilotModels, mediaModels, shellCatalog } from './models.ts';
import { activeGameProject } from '../chrome/projects.ts';

function lifetime(t) {
  const controller = new AbortController();
  const listeners = new Set();
  t.after(() => controller.abort());
  return {
    signal: controller.signal, account: {
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    },
    change() { listeners.forEach(fn => fn()); },
    stop() { controller.abort(); assert.equal(listeners.size, 0); },
  };
}

test('runtime configuration ignores late bodies after switching users or unmounting', async t => {
  const host = lifetime(t);
  const bodies = [];
  const config = createRuntimeConfig({
    url(kind, path) { assert.equal(kind, 'game'); return path; },
    async request(path, init) {
      assert.equal(path, '/games/runtime-config');
      assert.equal(init.redirect, 'error');
      const body = Promise.withResolvers();
      bodies.push(body);
      return { ok: true, json: () => body.promise };
    },
  }, host.account, host.signal);
  await setImmediate();
  host.change();
  bodies[1].resolve({ publishMarket: 'cn', previewOrigin: 'https://preview.example' });
  await setImmediate();
  bodies[0].resolve({ publishMarket: 'global', previewOrigin: 'https://old.example' });
  await setImmediate();
  assert.equal(config.market(), 'cn');
  assert.equal(config.previewOrigin, 'https://preview.example');
  host.change();
  assert.equal(config.market(), undefined);
  host.stop();
  bodies[2].resolve({ publishMarket: 'cn', previewOrigin: 'https://late.example' });
  await setImmediate();
  assert.equal(config.previewOrigin, undefined);
  assert.equal(config.market(), undefined);
});

test('a project activation in flight clears on account change, close and disposal', async t => {
  const host = lifetime(t);
  const first = Promise.withResolvers();
  const calls = [];
  const project = activeGameProject({ ...host, projects: {
    async setActive({ project }) {
      calls.push(project);
      if (calls.length === 1) await first.promise;
      return { ok: true };
    },
  } });
  project.select('one');
  await setImmediate();
  host.change();
  first.resolve();
  await setImmediate();
  assert.deepEqual(calls, [{ id: 'one' }, null]);
  project.select('two');
  await setImmediate();
  project.select(null);
  await setImmediate();
  project.select('three');
  await setImmediate();
  await project.dispose();
  assert.deepEqual(calls.slice(2), [{ id: 'two' }, null, { id: 'three' }, null]);
  host.stop();
});

test('failed project updates discard stale labels and allow another attempt', async t => {
  const host = lifetime(t);
  const calls = [];
  const project = activeGameProject({ ...host, projects: {
    async setActive({ project }) {
      calls.push(project);
      return { ok: calls.length !== 2 };
    },
  } });
  for (const id of ['one', 'two', 'two']) {
    project.select(id);
    await setImmediate();
  }
  await project.dispose();
  assert.deepEqual(calls, [{ id: 'one' }, { id: 'two' }, null, { id: 'two' }, null]);
});

test('optional model summaries enrich exact identities and retain Game capabilities', async () => {
  const entries = [
    { provider: 'p', modelId: 'm', kind: 'text', enabled: true, id: 'p:m', label: 'Shared' },
    { provider: 'p', modelId: 'i', kind: 'image', enabled: true, id: 'p:i', label: 'Image' },
    { provider: 'p', modelId: 'd', kind: 'image', enabled: false, id: 'p:d', label: 'Disabled' },
  ];
  const catalog = await shellCatalog({ async listModels(params) {
    assert.deepEqual(params, { refresh: true });
    return { ok: true, data: { status: 'ready', models: entries } };
  } }, true);
  const agent = { id: 'pilot', models: [{ id: 'p/m', reasoning: ['auto'] }, { id: 'own' }] };
  applyPilotModels({ runtimes: [{ id: 'service:pilot', agents: [agent] }] }, catalog);
  assert.deepEqual(agent.models, [{ id: 'p/m', reasoning: ['auto'], label: 'Shared' }, { id: 'own' }]);
  const image = { modality: 'image', provider: 'p', modelId: 'i', maxInputImages: 3 };
  const details = [image, { ...image, modelId: 'd' }];
  assert.deepEqual(mediaModels(details, catalog), [{ ...image, label: 'Image' }]);
  assert.deepEqual(mediaModels(details, { status: 'auth-required' }), []);
  assert.equal(mediaModels(details, await shellCatalog(undefined, false)), details);
  assert.equal(mediaModels(details, await shellCatalog({ listModels: async () => ({ ok: false }) }, false)), details);
});
