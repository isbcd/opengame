import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createZipArchive, readZipEntries } from '../../shared/browser-zip.ts';
import { createPat, InMemoryAuthStore } from '../../src/auth/index.ts';
import { DEFAULT_PAT_SCOPES } from '../../src/contracts/auth.ts';
import { createMcpHttpRoutes, InMemoryMcpSessionStore, McpToolDispatcher } from '../../src/mcp/index.ts';
import { createCloudHtmlArtifactPublisher } from '../../src/services/html-community/cloud-publisher.ts';
import { HtmlCommunityService } from '../../src/services/html-community/service.ts';
import { createInMemoryHtmlCommunityStore } from './html-community-test-store.ts';
import { makeConfig } from './mcp-pilot-turn.fixture.ts';

const limit = 20 * 1024 * 1024;
const entry = Buffer.from('<!doctype html><title>Garden</title><main>Garden</main><script src="assets/seed.js"></script>');
const script = Buffer.from('document.querySelector("main").dataset.ready="yes";');

async function directoryZip(size?: number) {
  const files = [{ name: 'index.html', data: entry }, { name: 'assets/seed.js', data: script }];
  const small = await createZipArchive(files, { deflate: false });
  if (!size) return small;
  files[1]!.data = Buffer.concat([script, Buffer.alloc(size - small.length, 32)]);
  return createZipArchive(files, { deflate: false });
}

test('Directory fixtures retain referenced files across the free upload boundary', async () => {
  for (const size of [undefined, limit - 1, limit, limit + 1]) {
    const zip = await directoryZip(size);
    if (size) assert.equal(zip.length, size);
    const files = await readZipEntries(zip);
    assert.equal(files.size, 2);
    assert.deepEqual(Buffer.from(files.get('index.html')!), entry);
    const asset = files.get('assets/seed.js')!;
    assert.deepEqual(Buffer.from(asset.subarray(0, script.length)), script);
    if (size) assert.ok(asset.length > limit - 1024);
  }
});

function payload(value: unknown) {
  assert.ok(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

async function connectLocal(t: TestContext) {
  const config = { ...makeConfig(), APP_PUBLIC_ORIGIN: 'http://127.0.0.1' };
  const store = new InMemoryAuthStore();
  const { user, workspace } = store.seedWorkspace({ displayName: 'Garden author' });
  const pat = await createPat(store, {
    authMode: 'oidc', authMethod: 'session_cookie', entry: 'web', role: 'owner',
    userId: user.id, workspaceId: workspace.id, scopes: DEFAULT_PAT_SCOPES,
  }, { name: 'Local acceptance', scopes: [...DEFAULT_PAT_SCOPES] });
  const dataDir = await mkdtemp(join(tmpdir(), 'garden-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const shareOrigin = 'https://share.example.test';
  const htmlCommunity = new HtmlCommunityService({
    store: createInMemoryHtmlCommunityStore(),
    publisher: createCloudHtmlArtifactPublisher({ shareOrigin, trustedOrigins: [shareOrigin], dataDir }),
  });
  const app = new Hono();
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = new URL('/mcp', 'http://127.0.0.1:' + address.port);
  config.APP_PUBLIC_ORIGIN = url.origin;
  app.route('/', createMcpHttpRoutes({
    config, dispatcher: new McpToolDispatcher(config, { htmlCommunity }),
    sessionStore: new InMemoryMcpSessionStore(), auth: { config, store },
  }));
  assert.equal((await fetch(url, { method: 'POST' })).status, 401);
  const client = new Client({ name: 'local-acceptance', version: '1' });
  t.after(() => client.close());
  const authorization = 'Bearer ' + pat.token;
  await client.connect(new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization } },
  }));
  const name = 'opendesign_publish';
  return { client, name, url, authorization };
}

test('A standard HTTP client can initialize a local cloud session', async t => {
  const { client } = await connectLocal(t);
  assert.ok((await client.listTools()).tools.length > 0);
});

test('A standard HTTP client can discover and list HTML publications locally', async t => {
  const { client, name } = await connectLocal(t);
  assert.ok((await client.listTools()).tools.some(tool => tool.name === name));
  const result = await client.callTool({ name, arguments: { target: 'html_community', action: 'list' } });
  assert.ok(!result.isError);
  assert.deepEqual(payload(result.structuredContent).publications, []);
});

for (const kind of ['single', 'directory', 'near-limit'] as const) {
  test('Local HTML approval handoff for ' + kind, async t => {
    const { client, name, url, authorization } = await connectLocal(t);
    const call = async (action: string, params: Record<string, unknown>, approvalId?: string) => {
      const result = await client.callTool({
        name, arguments: { target: 'html_community', action, params, approvalId },
      });
      if (action === 'publish') {
        assert.equal(result.isError, true);
        assert.equal(payload(result.structuredContent).code, 'PUBLISH_APPROVAL_REQUIRED');
      } else {
        assert.ok(!result.isError, action + ' returned a tool error');
      }
      return payload(result.structuredContent);
    };
    const single = kind === 'single';
    const bytes = single ? Buffer.from('<!doctype html><title>Garden</title><main>Garden</main>')
      : await directoryZip(kind === 'near-limit' ? limit - 1 : undefined);
    const upload = await call('prepare_upload', {
      kind: single ? 'html' : 'zip', filename: single ? 'index.html' : 'garden.zip', sizeBytes: bytes.length,
    });
    assert.equal(upload.maxBytes, limit);
    assert.ok(typeof upload.uploadId === 'string' && upload.uploadId.length > 0);
    assert.ok(typeof upload.uploadUrl === 'string' && typeof upload.method === 'string');
    const endpoint = new URL(upload.uploadUrl, url);
    assert.equal(endpoint.origin, url.origin);
    assert.equal(upload.method, 'PUT');
    const response = await fetch(endpoint, {
      method: upload.method, body: new Uint8Array(bytes), redirect: 'error',
      headers: { authorization, 'content-type': single ? 'text/html' : 'application/zip' },
    });
    assert.ok(response.ok);
    const params = { uploadId: upload.uploadId, title: 'Garden' };
    const pending = await call('publish', params);
    assert.equal(pending.code, 'PUBLISH_APPROVAL_REQUIRED');
    assert.equal(pending.applied, false);
    assert.ok(typeof pending.approvalId === 'string' && pending.approvalId.length > 0);
    assert.ok(typeof pending.approvalUrl === 'string');
    assert.equal(new URL(pending.approvalUrl).origin, url.origin);
    assert.deepEqual((await call('list', {})).publications, []);
    const retry = await call('publish', params, pending.approvalId);
    assert.equal(retry.applied, false);
    assert.deepEqual((await call('list', {})).publications, []);
  });
}
