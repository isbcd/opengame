import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { CreateBucketCommand, DeleteObjectCommand, ListMultipartUploadsCommand } from '@aws-sdk/client-s3';
import { Client, Pool } from 'pg';
import { amr, digest } from '../server/cloud/auth/amr.ts';
import { sessionCookie } from '../server/cloud/auth/session.ts';
import { cloudApp } from '../server/cloud/routes/index.ts';
import { bucketOf, collectExpired } from '../server/cloud/routes/assets/objects.ts';
import { blobKey, storage, temporaryKey } from '../server/cloud/storage/index.ts';
import { migrate } from '../server/db/migrate.ts';
import { cloudPrefix, smallUploadLimit, workspaceHeader } from '../shared/cloud-contracts.ts';
import { DEFAULT_PRISM_OPENTV_RESOURCE_ID, OPENTV_R2_PUBLIC_ORIGIN } from '../shared/prism-templates.ts';

const env = {
  S3_BUCKET: 'lane-a-' + randomUUID(), S3_REGION: 'us-east-1', S3_PRESIGN_GET_TTL_SEC: '1',
  OIDC_CLIENT_ID: 'fixture', OIDC_CLIENT_SECRET: 'fixture', OIDC_ISSUER: 'https://auth.invalid',
  OIDC_CALLBACK_URL: 'https://app.invalid/auth/callback', SESSION_SECRET: 'a'.repeat(32),
  APP_PUBLIC_ORIGIN: 'https://app.invalid', INTERACTIVE_PREVIEW_PUBLIC_ORIGIN: 'https://preview.invalid',
  AMR_API_INTERNAL_URL: 'http://vela-api', AMR_INTERNAL_TOKEN: 'synthetic',
};
const credentials = { accessKeyId: 'localtest', secretAccessKey: 'local-test-only' };
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test('resolves the configured S3 bucket without contacting a remote service', async t => {
  for (const forcePathStyle of [false, true]) {
    const store = storage(env, { credentials, forcePathStyle });
    t.after(() => store.client.destroy());
    assert.equal(await bucketOf(store), env.S3_BUCKET);
  }
});

test('malformed revisions, coordinates and upload sizes fail before storage access', async t => {
  const db = new Pool();
  const store = storage(env, { credentials });
  t.after(() => db.end());
  t.after(() => store.client.destroy());
  const query = t.mock.method(db, 'query', async () => ({ rows: [{ auth_user_id: 'auth', app_user_id: 'user' }] }));
  const api = amr(env);
  t.mock.method(api, 'membership', async () => ({
    workspaceId: 'ws', appUserId: 'user', memberId: 'member', role: 'editor', writable: true,
  }));
  const app = cloudApp(db, api, store, env);
  const path = '/projects/p/canvases/c';
  const requests = [
    ['PUT', path, { graph: {}, revision: '1.2' }],
    ['PUT', path, { graph: {}, revision: '9223372036854775808' }],
    ['PATCH', path + '/positions', { positions: { n: { x: 0, y: '1' } } }],
    ['PATCH', path + '/positions', { graph: { nodes: [] }, positions: {} }],
    ['POST', '/assets/uploads/init', { sizeBytes: smallUploadLimit, sha256: digest('x') }],
    ['POST', '/assets/uploads/init', { sizeBytes: 0 }],
    ['POST', '/assets/sign', { assetIds: ['a'] }],
  ] as const;
  for (const [method, target, input] of requests) {
    const response = await app.request(cloudPrefix + target, {
      method, headers: { host: 'app.invalid', 'content-type': 'application/json',
        cookie: sessionCookie + '=fixture', [workspaceHeader]: 'ws' },
      body: JSON.stringify(input),
    });
    assert.equal(response.status, 400);
  }
  assert.equal(query.mock.callCount(), requests.length);
});

// Opt in only with the disposable services from deploy/docker-compose.test.yml.
test('Lane A with PostgreSQL 16 and MinIO', { skip: !process.argv.includes('--integration') }, async t => {
  const connectionString = 'postgres://postgres:local-test-only@127.0.0.1:55432/opentv';
  const client = new Client({ connectionString });
  await client.connect();
  try {
    assert.match((await client.query('SELECT version()')).rows[0].version, /^PostgreSQL 16\./);
    await migrate(client);
  } finally {
    await client.end();
  }
  const db = new Pool({ connectionString });
  const store = storage(env, { endpoint: 'http://127.0.0.1:59000', forcePathStyle: true, credentials });
  t.after(() => db.end());
  t.after(() => store.client.destroy());
  await store.client.send(new CreateBucketCommand({ Bucket: env.S3_BUCKET }));
  const a = randomUUID(), b = randomUUID();
  const sessions = new Map<string, string>();
  for (const workspace of [a, b]) {
    const secret = randomUUID();
    sessions.set(workspace, secret);
    await db.query(`INSERT INTO tv_auth_sessions VALUES ($1,'auth','user',$2,now() + interval '1 hour')`,
      [digest(secret), workspace]);
  }
  const upstream = amr(env, async url => Response.json({
    authUserId: 'auth', appUserId: 'user', status: 'active', active: true,
    workspace: { workspaceId: new URL(String(url)).searchParams.get('workspaceId'), workspaceMemberId: 'member',
      role: 'editor', lifecycleState: 'active', effectiveWriteAccess: 'writable' },
  }));
  const app = cloudApp(db, upstream, store, env);
  function call(path: string, method = 'GET', input?: unknown, workspace = a, session = workspace) {
    return app.request(cloudPrefix + path, {
      method, headers: { host: 'app.invalid', 'content-type': 'application/json',
        cookie: sessionCookie + '=' + sessions.get(session), [workspaceHeader]: workspace },
      body: JSON.stringify(input),
    });
  }
  async function json(path: string, method = 'GET', input?: unknown, workspace = a) {
    const response = await call(path, method, input, workspace);
    assert.ok(response.ok, method + ' ' + path + ' returned ' + response.status);
    return response.json();
  }
  const uploads = '/assets/uploads';
  async function upload(bytes: Buffer<ArrayBuffer>, options = {}) {
    const init = await json(uploads + '/init', 'POST', { sizeBytes: bytes.length, ...options });
    assert.equal(init.deduplicated, false);
    const parts = [];
    for (const { partNumber, putUrl } of init.parts) {
      const chunk = bytes.subarray((partNumber - 1) * init.partSizeBytes, partNumber * init.partSizeBytes);
      assert.match(new URL(putUrl).searchParams.get('X-Amz-SignedHeaders')!, /content-length/);
      const put = await fetch(putUrl, { method: 'PUT', body: chunk });
      assert.equal(put.status, 200);
      parts.push({ partNumber, etag: put.headers.get('etag') });
    }
    return { commit: uploads + '/' + init.uploadId + '/commit', parts, uploadId: init.uploadId };
  }
  const bytes = Buffer.alloc(smallUploadLimit - 1, 27);
  const sha = hash(bytes);
  const small = await upload(bytes, { sha256: sha });
  assert.equal(small.parts.length, 2);
  assert.equal((await db.query('SELECT project_id FROM tv_upload_sessions WHERE workspace_id = $1', [a]))
    .rows[0].project_id, null);
  assert.equal((await call(small.commit, 'POST', small, b)).status, 404);
  assert.equal((await call(small.commit, 'POST', { parts: small.parts.slice(1) })).status, 400);
  assert.deepEqual(await json(small.commit, 'POST', small), { blobSha256: sha });
  assert.equal((await call(small.commit, 'POST', small)).status, 404);
  assert.equal(await store.exists(temporaryKey(a, small.uploadId)), false);
  const { project, canvas } = await json('/projects', 'POST', { title: 'One' });
  const root = '/projects/' + project.id;
  const path = root + '/canvases/' + canvas.id;

  await t.test('project and canvas CRUD, concurrent BIGINT CAS and disjoint drag updates', async () => {
    assert.equal((await json('/projects')).projects.length, 1);
    assert.equal((await json(root, 'PATCH', { name: 'Edited' })).project.title, 'Edited');
    assert.equal((await json(root)).project.name, 'Edited');
    assert.equal((await call(root, 'PUT', { title: ' ' })).status, 400);
    const extra = await json(root + '/canvases', 'POST', { graph: { nodes: [] } });
    assert.equal((await json(root + '/canvases')).canvases.length, 2);
    assert.equal((await call(root + '/canvases/' + extra.id, 'DELETE')).status, 204);
    const revision = '9007199254740993';
    await db.query('DELETE FROM tv_canvases WHERE workspace_id = $1 AND canvas_id = $2', [a, canvas.id]);
    await db.query('INSERT INTO tv_canvases(workspace_id, project_id, canvas_id, revision) VALUES ($1,$2,$3,$4)',
      [a, project.id, canvas.id, revision]);
    const actual = (await json(path)).revision;
    assert.equal(actual, revision);
    for (const bad of [1, '0', '-1', '9223372036854775808', '1.2', '1e1']) {
      assert.equal((await call(path, 'PUT', { revision: bad, graph: {} })).status, 400);
    }
    const drags = Array.from({ length: 15 }, (_, i) => json(path + '/positions', 'PATCH',
      { positions: { ['n' + i]: { x: i, y: -i } } }));
    for (const result of await Promise.all(drags)) assert.equal(result.revision, actual);
    assert.equal((await call(path + '/positions', 'PATCH', { positions: { n: { x: null, y: 1 } } })).status, 400);
    const writes = await Promise.all([1, 2].map(n => call(path, 'PUT', { revision: actual, graph: { n } })));
    assert.deepEqual(writes.map(r => r.status).sort(), [200, 409]);
    const next = String(BigInt(actual) + 1n);
    assert.deepEqual(await writes.find(r => r.status === 409)!.json(),
      { error: 'canvas_revision_conflict', currentRevision: next });
    const saved = await json(path);
    assert.equal(saved.revision, next);
    assert.equal(Object.keys(saved.nodePositions).length, 15);
    assert.equal((await json(path + '/duplicate', 'POST', {})).revision, '1');
    assert.equal((await call(path, 'GET', undefined, b, a)).status, 403);
    assert.equal((await call(path, 'PUT', { revision: next, graph: {} }, b)).status, 404);
    assert.equal((await call(path + '/positions', 'PATCH', { positions: {} }, b)).status, 404);
    assert.equal((await call(root, 'DELETE', undefined, b)).status, 404);
  });

  const bound = await json(root + '/assets', 'POST', { blobSha256: sha });
  const media = root + '/assets/' + bound.assetId + '/file';
  await t.test('workspace dedup, project, material and adaptation binding', async () => {
    const input = { sizeBytes: bytes.length, sha256: sha };
    const hit = await json(uploads + '/init', 'POST', { projectId: project.id, ...input });
    assert.equal(hit.deduplicated, true);
    assert.equal(hit.asset.blobSha256, sha);
    assert.equal((await json(uploads + '/init', 'POST', input, b)).deduplicated, false);
    assert.equal((await call(uploads + '/init', 'POST', { projectId: project.id, ...input }, b)).status, 404);
    const material = await json('/materials', 'POST', { name: 'Cast', blobSha256: sha });
    assert.equal((await json('/materials')).materials.length, 1);
    assert.equal((await call('/materials/' + material.material_id, 'GET', undefined, b)).status, 404);
    const file = await call('/materials/' + material.material_id + '/file');
    assert.ok(Number(new URL(file.headers.get('location')!).searchParams.get('X-Amz-Expires')) >= 900);
    assert.equal((await call('/materials/' + material.material_id, 'DELETE')).status, 204);
    assert.equal((await call('/assets/adapt-sources', 'POST', { blobSha256: sha }, b)).status, 404);
    await json('/assets/adapt-sources', 'POST', { blobSha256: sha });
    const { rows } = await db.query('SELECT ref_count FROM tv_workspace_blobs WHERE workspace_id = $1', [a]);
    assert.equal(rows[0].ref_count, '3');
  });

  await t.test('HEAD never redirects, signed URLs allow Range, tenants cannot sign each other’s assets', async () => {
    const input = { projectId: project.id, assetIds: [bound.assetId] };
    assert.equal((await call('/assets/sign', 'POST', input, b)).status, 404);
    const { urls } = await json('/assets/sign', 'POST', input);
    const url = new URL(urls[bound.assetId].url);
    assert.ok(Number(url.searchParams.get('X-Amz-Expires')) >= 900);
    const range = await fetch(url, { headers: { Range: 'bytes=2-9' } });
    assert.equal(range.status, 206);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(2, 10));
    for (const [target, workspace, status] of [[media, a, 200], [media, b, 404],
      [root + '/assets/file?path=' + bound.assetId, a, 200], [root + '/assets/missing/file', a, 404]] as const) {
      const head = await call(target, 'HEAD', undefined, workspace);
      assert.equal(head.status, status);
      assert.equal(head.headers.get('location'), null);
      if (status === 200) assert.equal(head.headers.get('content-length'), String(bytes.length));
    }
  });

  await t.test('20 MiB streams through hash on commit, wrong digests and oversized uploads fail', async t => {
    for (const sizeBytes of [smallUploadLimit, smallUploadLimit + 1]) {
      assert.equal((await call(uploads + '/init', 'POST', { sizeBytes, sha256: sha })).status, 400);
    }
    assert.equal((await call(uploads + '/init', 'POST', { sizeBytes: 500 * 1024 ** 2 + 1 })).status, 400);
    const large = Buffer.alloc(smallUploadLimit, 14);
    const pending = await upload(large, { projectId: project.id });
    const spy = t.mock.method(store, 'hash');
    const { asset } = await json(pending.commit, 'POST', pending);
    assert.equal(spy.mock.callCount(), 1);
    assert.equal(spy.mock.calls[0].arguments[0], temporaryKey(a, pending.uploadId));
    assert.equal(asset.blobSha256, hash(large));
    const key = blobKey(a, asset.blobSha256);
    assert.equal(await store.hash(key), asset.blobSha256);
    await store.client.send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: key }));
    assert.equal((await call('/assets/' + project.id + '/' + asset.assetId, 'HEAD')).status, 404);
    const bad = await upload(Buffer.from('wrong'), { sha256: digest('expected') });
    assert.equal((await call(bad.commit, 'POST', bad)).status, 422);
  });

  await t.test('a rolled-back commit can retry the completed object exactly once', async t => {
    const payload = Buffer.from('retry');
    const pending = await upload(payload);
    const failure = t.mock.method(store, 'hash', async () => { throw new Error('Interrupted read'); });
    assert.equal((await call(pending.commit, 'POST', pending)).status, 503);
    failure.mock.restore();
    assert.equal(await store.exists(temporaryKey(a, pending.uploadId)), true);
    const responses = await Promise.all([0, 1].map(() => call(pending.commit, 'POST', pending)));
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 404]);
    assert.equal((await responses.find(r => r.ok)!.json()).blobSha256, hash(payload));
    assert.equal(await store.exists(temporaryKey(a, pending.uploadId)), false);
  });

  await t.test('community templates persist trusted CDN references without fetching the media', async t => {
    const cdn = OPENTV_R2_PUBLIC_ORIGIN + '/preview.mp4';
    const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({
      resourceId: DEFAULT_PRISM_OPENTV_RESOURCE_ID, environment: 'prod', channel: 'default',
      publicationId: 'release', defaultLocale: 'en', content: { en: { pageId: 'templates.opentv',
        templates: [{ id: 'sample', name: 'Sample', previewVideoUrl: cdn, coverImageUrl: 'https://unknown.invalid/a' }] } },
    }));
    const catalog = cloudApp(db, upstream, store, env);
    const response = await catalog.request(cloudPrefix + '/projects/from-template', {
      method: 'POST', headers: { host: 'app.invalid', 'content-type': 'application/json',
        [workspaceHeader]: a, cookie: sessionCookie + '=' + sessions.get(a) },
      body: JSON.stringify({ templateId: 'sample' }),
    });
    assert.equal(response.status, 201);
    const data = await response.json();
    assert.equal(data.assets.length, 1);
    const target = '/assets/' + data.project.id + '/' + data.assets[0].assetId;
    assert.equal((await call(target, 'HEAD')).status, 200);
    assert.equal((await call(target)).headers.get('location'), cdn);
    assert.equal((await call(target, 'GET', undefined, b)).status, 404);
    assert.equal((await json('/projects/' + data.project.id + '/assets')).assets[0].blobSha256, null);
    assert.equal(mock.mock.callCount(), 1);
  });

  await t.test('GC aborts expired sessions and removes only expired unreferenced uploads', async () => {
    const pending = await upload(Buffer.from('unused'), { projectId: null });
    const { blobSha256 } = await json(pending.commit, 'POST', pending);
    const unused = blobKey(a, blobSha256);
    assert.equal(await store.exists(unused), true);
    await db.query(`UPDATE tv_workspace_blobs SET unreferenced_at = now() - interval '25 hours'
      WHERE workspace_id = $1 AND ref_count = 0`, [a]);
    await db.query('UPDATE tv_upload_sessions SET expires_at = now() WHERE workspace_id = $1', [b]);
    await collectExpired(db, store);
    assert.equal(await store.exists(unused), false);
    assert.equal(await store.exists(blobKey(a, sha)), true);
    assert.equal((await db.query('SELECT 1 FROM tv_upload_sessions WHERE workspace_id IN ($1,$2)', [a, b])).rowCount, 0);
    const abandoned = await upload(Buffer.from('project removed'), { projectId: project.id });
    assert.equal((await call(root, 'DELETE')).status, 204);
    assert.equal((await call(abandoned.commit, 'POST', abandoned)).status, 404);
    await collectExpired(db, store);
    const listing = await store.client.send(new ListMultipartUploadsCommand({ Bucket: env.S3_BUCKET }));
    assert.equal(listing.Uploads?.length ?? 0, 0);
    assert.equal((await call(path)).status, 404);
    assert.equal((await call(media, 'HEAD')).status, 404);
  });
});
