import assert from 'node:assert/strict';
import test from 'node:test';
import { cloudFeatures } from '../shared/cloud-features.ts';
import { cloudPrefix, smallUploadLimit, workspaceHeader } from '../shared/cloud-contracts.ts';
import { cloudEnabled, cloudScope, loginPath, switchWorkspace } from '../web/src/api/cloud.ts';
import { apiFetch, mountApi } from '../web/src/api/transport.ts';
import { upload, signAssets, signedUrl } from '../web/src/api/cloudAssets.ts';
import { canvasDocument, writeCloudCanvas, type CloudRequest } from '../web/src/api/cloudCanvas.ts';
import { pollCloudResult, quoteBatch, workflowJob } from '../web/src/api/cloudJobs.ts';
import { createTestViteModuleLoader } from './helpers/vite-loader.ts';

test.afterEach(() => switchWorkspace());

test('deny desktop capabilities even if advertised, retain supported cloud studios and MCP', () => {
  switchWorkspace('one');
  assert.equal(cloudEnabled('AdaptStudio'), false);
  cloudScope()!.features = { ...cloudFeatures, LocalH3: true, LocalAgents: true };
  for (const feature of ['LocalFileSystem', 'LocalH3', 'LocalAgents', 'LocalMcp', 'DesktopUpdates', 'YtDlpScrape'] as const) {
    assert.equal(cloudEnabled(feature), false, feature);
  }
  for (const feature of ['SingleMainShell', 'AdaptStudio', 'Sculta3D', 'InteractiveStudio', 'RemoteMcp'] as const) {
    assert.equal(cloudEnabled(feature), true, feature);
  }
  const url = new URL('https://example.invalid/projects/p/canvas/c?tab=x&workspaceId=one');
  const login = new URL(loginPath(url, 'one'), url);
  assert.equal(login.pathname, '/auth/login');
  assert.equal(login.searchParams.get('returnTo'), url.pathname + url.search);
  assert.equal(login.searchParams.get('workspaceId'), 'one');
});

test('workspace change aborts the host signal and rejects an ignored abort, even after switching back', async () => {
  type Mount = Parameters<typeof mountApi>[0];
  const account = (id: string) => ({ state: 'signed-in' as const, workspace: { id, name: id, role: 'owner' as const } });
  let change!: (next: ReturnType<typeof account>) => void;
  let signal!: AbortSignal;
  const late = Promise.withResolvers<Response>();
  const calls: string[] = [];
  const dispose = mountApi({
    account: account('one'), manifest: { name: 'opentv' },
    sdk: {
      session: { on: (_: string, callback: typeof change) => { change = callback; return () => {}; } },
      fetch(path: string, init: RequestInit) {
        assert.equal(path, cloudPrefix + '/projects');
        calls.push(new Headers(init.headers).get(workspaceHeader)!);
        signal = init.signal!;
        return calls.length === 1 ? late.promise : Promise.resolve(Response.json([]));
      },
    } as unknown as Mount['sdk'],
  });
  try {
    const pending = apiFetch('/projects', { headers: { [workspaceHeader]: 'spoof' } });
    change(account('two'));
    assert.ok(signal.aborted);
    await apiFetch('/projects');
    change(account('one'));
    late.resolve(Response.json({ private: true }));
    await assert.rejects(pending, { name: 'AbortError' });
    assert.deepEqual(calls, ['one', 'two']);
  } finally { dispose(); }
});

test('small file computes SHA-256 and deduplicates without a project or PUT', async () => {
  switchWorkspace('one');
  const request = async (path: string, init: RequestInit) => {
    assert.equal(path, '/assets/uploads/init');
    assert.deepEqual(JSON.parse(String(init.body)), {
      sizeBytes: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    });
    return { deduplicated: true, blobSha256: 'existing' };
  };
  assert.equal((await upload(request as CloudRequest, new Blob(['abc']))).blobSha256, 'existing');
});

for (const size of [smallUploadLimit, smallUploadLimit + 1]) {
  test('direct multipart PUT never reads the whole blob at size ' + size, async t => {
    switchWorkspace('one');
    const file = new Blob([new Uint8Array(size)]);
    t.mock.method(file, 'arrayBuffer', () => assert.fail('whole-file read'));
    const partSizeBytes = smallUploadLimit / 2;
    const parts = Array.from({ length: Math.ceil(size / partSizeBytes) }, (_, i) =>
      ({ partNumber: i + 1, putUrl: 'https://storage.invalid/' + i }));
    let sent = 0;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(url, parts[sent].putUrl);
      assert.equal(init.credentials, 'omit');
      assert.equal(init.headers, undefined);
      assert.equal(init.method, 'PUT');
      assert.equal((init.body as Blob).size, Math.min(partSizeBytes, size - sent * partSizeBytes));
      return new Response(null, { headers: { etag: 'tag' + ++sent } });
    });
    const request = async (path: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (path.endsWith('/init')) {
        assert.deepEqual(body, { sizeBytes: size, projectId: 'p' });
        return { uploadId: 'u', parts, partSizeBytes };
      }
      assert.equal(path, '/assets/uploads/u/commit');
      assert.equal(sent, parts.length);
      assert.deepEqual(body.parts, parts.map(({ partNumber }) => ({ partNumber, etag: 'tag' + partNumber })));
      return { blobSha256: 'bound' };
    };
    assert.equal((await upload(request as CloudRequest, file, 'p')).blobSha256, 'bound');
  });
}

test('signed media is project and workspace scoped and never stored in a canvas', async () => {
  switchWorkspace('one');
  await signAssets((async (path, init) => {
    assert.equal(path, '/assets/sign');
    assert.deepEqual(JSON.parse(String(init?.body)), { projectId: 'p', assetIds: ['a'] });
    return { urls: { a: { url: 'https://storage.invalid/media', expiresAt: '2099-01-01' } } };
  }) as CloudRequest, 'p', ['a', 'a']);
  assert.ok(signedUrl('p', 'a'));
  assert.equal(signedUrl('q', 'a'), '');
  switchWorkspace('two');
  assert.equal(signedUrl('p', 'a'), '');
});

const row = {
  id: 'c', revision: '7', nodePositions: { n: { x: 1, y: 2 } },
  graph: { nodes: [{ id: 'n', type: 'text', data: { prompt: 'before' } }], edges: [] },
};

test('drag only patches node positions and cannot advance the structural revision', async () => {
  switchWorkspace('one');
  const base = canvasDocument('p', row);
  const next = structuredClone(base);
  next.nodes[0].position.x = 90;
  next.viewport = { x: 9, y: 0, zoom: 2 };
  const writes: string[] = [];
  const request = (async (path, init) => {
    writes.push(init?.method + ' ' + path);
    assert.deepEqual(JSON.parse(String(init?.body)), { positions: { n: { x: 90, y: 2 } } });
    return { revision: '8' };
  }) as CloudRequest;
  const saved = await writeCloudCanvas(request, next, base);
  assert.equal(saved.revision, '7');
  assert.deepEqual(writes, ['PATCH /projects/p/canvases/c/positions']);
});

test('409 offers refresh, preserves local edits and incorporates background outputs before retrying', async t => {
  const vite = await createTestViteModuleLoader(t);
  const cloud = await vite.ssrLoadModule('/src/api/cloud.ts');
  const { api, ApiError } = await vite.ssrLoadModule('/src/api/client.ts');
  const { finishCanvasWrite } = await vite.ssrLoadModule('/src/store/writeCanvas.ts');
  cloud.switchWorkspace('one');
  const base = canvasDocument('p', row);
  const edit = structuredClone(base);
  edit.nodes[0].data.prompt = 'draft';
  const latest = structuredClone(base);
  latest.revision = '8';
  latest.nodes[0].data.status = 'completed';
  latest.nodes[0].data.outputAssets = [];
  const originals = new WeakMap([[edit, base]]);
  const queued = new Map([['k', edit]]);
  let approved = false;
  let prompts = 0;
  const state = {
    canvases: { k: edit }, historyPast: {}, historyFuture: {}, locale: 'en-US',
    getActiveCanvas: () => edit,
    requestConfirmation: async (message: string) => {
      assert.match(message, /refresh and merge/i);
      prompts++;
      return approved;
    },
  };
  const ctx = {
    activeProjectId: 'p', key: 'k', queued, originals, get: () => state,
    set: (update: (s: typeof state) => object) => Object.assign(state, update(state)),
    unacknowledged: new Map(), rebase: () => {}, acknowledge: () => true,
  };
  const attempt = () => {
    ctx.unacknowledged.set('k', []);
    return finishCanvasWrite(ctx, edit, { error: new ApiError('canvas_revision_conflict', 409) });
  };
  const read = t.mock.method(api, 'getCanvas', async () => latest);
  const save = t.mock.method(api, 'saveCanvas', async (_: string, doc: typeof edit) => doc);
  // Switching while the conflict copy loads must not prompt the next workspace.
  const stale = attempt();
  cloud.switchWorkspace('two');
  await assert.rejects(stale, { name: 'AbortError' });
  assert.equal(prompts, 0);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(save.mock.callCount(), 0);

  cloud.switchWorkspace('one');
  await assert.rejects(attempt());
  assert.equal(read.mock.callCount(), 0);
  assert.equal(state.canvases.k, edit);
  approved = true;
  await attempt();
  assert.equal(prompts, 2);
  assert.equal(save.mock.callCount(), 1);
  assert.equal(state.canvases.k.revision, '8');
  assert.equal(state.canvases.k.nodes[0].data.prompt, 'draft');
  assert.equal(state.canvases.k.nodes[0].data.status, 'completed');
  assert.deepEqual(state.canvases.k.nodes[0].data.outputAssets, []);
});

test('no paid action on declined quote, confirm reuses the exact priced batch', async () => {
  const batch = { batchId: 'b', canvasId: 'c', expectedRevision: '7' };
  const calls: string[] = [];
  const request = (async (path, init) => {
    calls.push(path);
    assert.deepEqual(JSON.parse(String(init?.body)), batch);
    return path.endsWith('/confirm') ? { executedRunId: 'run' } :
      { quoteId: 'card', baselineCost: '10', retakeCap: '2' };
  }) as CloudRequest;
  const signal = new AbortController().signal;
  await quoteBatch(request, 'p', batch, signal, async () => false);
  assert.equal(calls.length, 1);
  const run = await quoteBatch(request, 'p', batch, signal, async () => true);
  assert.equal(run?.executedRunId, 'run');
  assert.equal(calls[2], '/projects/p/quote-confirmations/card/confirm');
});

test('Adapt polls transitional states without resubmitting, and cancellation stays disabled', async () => {
  const pending = ['submitting', 'cancelling', 'succeeded'];
  for (const status of ['submitting', 'cancelling'] as const) {
    const job = workflowJob({ id: 'j', projectId: 'p', canvasId: 'c', status });
    assert.equal(job.cancellable, false);
    assert.equal(job.finishedAt, undefined);
  }
  const result = await pollCloudResult((async path => {
    assert.equal(path, '/generation/jobs/j');
    return { status: pending.shift(), result_payload: 'draft' };
  }) as CloudRequest, { jobId: 'j' }, new AbortController().signal, 0);
  assert.equal(result, 'draft');
  assert.equal(pending.length, 0);
});

test('background events and reconnect cannot overwrite an edit or flush it to a different workspace', async t => {
  const vite = await createTestViteModuleLoader(t);
  Object.assign(globalThis, {
    document: { documentElement: { setAttribute() {}, style: {} } },
    window: { matchMedia: () => ({ matches: false }), setTimeout, clearTimeout },
  });
  const cloud = await vite.ssrLoadModule('/src/api/cloud.ts');
  cloud.switchWorkspace('one');
  const { useAppStore, initializeStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const store = initializeStore({ get: () => null, set() {} });
  t.after(async () => {
    await store.dispose();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  const read = t.mock.method(api, 'getCanvas', async () => canvasDocument('p', row));
  const write = t.mock.method(api, 'saveCanvas', () => assert.fail('stale write'));
  t.mock.method(api, 'listJobs', async () => []);
  const doc = canvasDocument('p', row);
  useAppStore.setState({ activeProjectId: 'p', activeCanvasId: 'c', canvases: { 'p:c': doc } });
  const state = useAppStore.getState();
  state.updateNode('n', { prompt: 'editing' });
  assert.equal(store.canvasSaves.hasUnsavedChanges(), true);
  state.handleAppEvent({ type: 'connected' });
  state.handleAppEvent({ type: 'canvas:updated', projectId: 'p', canvasId: 'c', payload: { canvas: doc } });
  state.handleAppEvent({ type: 'node:updated', projectId: 'p', canvasId: 'c', nodeId: 'n', payload: { node: doc.nodes[0] } });
  assert.equal(useAppStore.getState().getActiveCanvas().nodes[0].data.prompt, 'editing');
  assert.equal(read.mock.callCount(), 0);
  cloud.switchWorkspace('two');
  await store.canvasSaves.flushAll();
  assert.equal(write.mock.callCount(), 0);
  assert.deepEqual(useAppStore.getState().canvases, {});
  assert.equal(useAppStore.getState().activeProjectId, null);
});

test('generated asset uses the job ID for signing and HEAD while preserving its display filename', async t => {
  const vite = await createTestViteModuleLoader(t);
  const cloud = await vite.ssrLoadModule('/src/api/cloud.ts');
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  cloud.switchWorkspace('one');
  const id = 'abcad000-0101-0101-0101-001122334455';
  const asset = { id, relativePath: id + '.mp4', kind: 'video' };
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get(workspaceHeader), 'one');
    calls.push(url);
    if (url.endsWith('/assets/sign')) {
      assert.deepEqual(JSON.parse(String(init.body)), { projectId: 'p', assetIds: [id] });
      return Response.json({ urls: { [id]: { url: 'https://storage.invalid/media', expiresAt: '2099-01-01' } } });
    }
    if (init.method === 'HEAD') {
      assert.equal(new URL(url, 'https://example.invalid').searchParams.get('path'), id);
      return new Response(null);
    }
    return Response.json({ ...row, graph: { nodes: [{ id: 'n', data: { outputAssets: [asset] } }] } });
  });
  const doc = await api.getCanvas('p', 'c');
  assert.equal(api.getAssetFileUrl('p', asset), 'https://storage.invalid/media');
  assert.equal(doc.nodes[0].data.outputAssets[0].relativePath, asset.relativePath);
  assert.equal(await api.assetFileExists('p', asset.relativePath), true);
  assert.equal(calls.length, 3);
});

test('copy and delete use the generated video ID in cloud and preserve local filenames', async t => {
  const vite = await createTestViteModuleLoader(t);
  const cloud = await vite.ssrLoadModule('/src/api/cloud.ts');
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  const id = 'abcad000-0101-0101-0101-001122334455';
  const filename = id + '.mp4';
  const calls: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push([init.method, url, init.body && JSON.parse(String(init.body))]);
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    if (url.endsWith('/assets/sign')) return Response.json({ urls: {} });
    return Response.json({ assetId: 'copy' }, { status: 201 });
  });
  cloud.switchWorkspace('one');
  assert.equal((await api.copyAsset('dst', 'src', filename)).id, 'copy');
  await api.deleteAsset('src', filename);
  cloud.switchWorkspace();
  await api.deleteAsset('src', filename);
  assert.deepEqual(calls, [
    ['POST', cloudPrefix + '/projects/dst/assets/copy', { sourceProjectId: 'src', assetId: id }],
    ['POST', cloudPrefix + '/assets/sign', { projectId: 'dst', assetIds: ['copy'] }],
    ['DELETE', cloudPrefix + '/projects/src/assets?path=' + id, undefined],
    ['DELETE', '/api/projects/src/assets?path=' + filename, undefined],
  ]);
});

test('all six Adapt operations accept 202 and poll the job exactly once on immediate completion', async t => {
  const vite = await createTestViteModuleLoader(t);
  const cloud = await vite.ssrLoadModule('/src/api/cloud.ts');
  const { remakeApi } = await vite.ssrLoadModule('/src/api/remake.ts');
  cloud.switchWorkspace('one');
  const posted: string[] = [];
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get(workspaceHeader), 'one');
    if (init.method === 'POST') {
      posted.push(url.slice(cloudPrefix.length));
      return Response.json({ jobId: 'adapt-' + posted.length }, { status: 202 });
    }
    assert.equal(url, cloudPrefix + '/generation/jobs/adapt-' + ++reads);
    return Response.json({ status: 'succeeded', result: {
      draft: 'draft', proposal: 'proposal', analysis: 'analysis', suggestions: [], member: 'cast',
    } });
  });
  assert.equal((await remakeApi.generateCast({ description: 'cast' })).member, 'cast');
  assert.equal((await remakeApi.analyzeReference({ storyText: 'scene' })).analysis, 'analysis');
  assert.deepEqual((await remakeApi.regenerateAdaptSuggestions('a')).suggestions, []);
  assert.equal(await remakeApi.draftAdaptScript({ analysisId: 'a' }), 'draft');
  assert.equal(await remakeApi.replanAdaptDraft({ analysisId: 'a' }), 'draft');
  assert.equal(await remakeApi.reviseAdaptShot({ analysisId: 'a', index: 0 }), 'proposal');
  assert.equal(reads, 6);
  assert.deepEqual(posted, ['/remake/cast/generate', '/remake/adapt/analyze',
    '/remake/adapt/a/regenerate-suggestions', '/remake/adapt/draft-script', '/remake/adapt/replan', '/remake/adapt/revise-shot']);
});

test('PAT management is project scoped, read-only by default, and never sends a token in a URL', async t => {
  const vite = await createTestViteModuleLoader(t);
  const cloud = await vite.ssrLoadModule('/src/api/cloud.ts');
  const { api } = await vite.ssrLoadModule('/src/api/client.ts');
  cloud.switchWorkspace('one');
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get(workspaceHeader), 'one');
    calls.push((init.method ?? 'GET') + ' ' + url.slice(cloudPrefix.length));
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    if (init.method === 'POST') {
      assert.deepEqual(JSON.parse(String(init.body)), { canWrite: false });
      return Response.json({ credentialId: 'test', token: 'synthetic' });
    }
    return Response.json({ credentials: [{ credentialId: 'test' }] });
  });
  assert.equal((await api.createCredential('p', false)).token, 'synthetic');
  const { credentials } = await api.listCredentials('p');
  await api.revokeCredential('p', credentials[0].credentialId);
  assert.deepEqual(calls, ['POST /projects/p/mcp-tokens', 'GET /projects/p/mcp-tokens', 'DELETE /projects/p/mcp-tokens/test']);
});

test('OPEND-7818: sculta-3d modal is blocked when Sculta3D feature is missing or false in cloud mode', async t => {
  const vite = await createTestViteModuleLoader(t);
  Object.assign(globalThis, {
    document: { documentElement: { setAttribute() {}, style: {} } },
    window: { matchMedia: () => ({ matches: false }), setTimeout, clearTimeout },
  });
  const cloud = await vite.ssrLoadModule('/src/api/cloud.ts');
  const { useAppStore, initializeStore } = await vite.ssrLoadModule('/src/store/useAppStore.ts');
  const store = initializeStore({ get: () => null, set() {} });
  t.after(async () => {
    cloud.switchWorkspace();
    await store.dispose();
    Reflect.deleteProperty(globalThis, 'document');
    Reflect.deleteProperty(globalThis, 'window');
  });

  cloud.switchWorkspace('one');
  useAppStore.getState().openModal('sculta-3d');
  assert.equal(useAppStore.getState().modal, null);

  cloud.cloudScope()!.features = { ...cloudFeatures, Sculta3D: false };
  useAppStore.getState().openModal('sculta-3d');
  assert.equal(useAppStore.getState().modal, null);

  cloud.cloudScope()!.features = { ...cloudFeatures, Sculta3D: true };
  useAppStore.getState().openModal('sculta-3d', 'assets/stage.glb');
  assert.deepEqual(useAppStore.getState().modal, { kind: 'sculta-3d', initialAssetPath: 'assets/stage.glb' });
});
