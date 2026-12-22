import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { AmrIdentityClient, amrIdentityCacheKey } from '../../src/auth/amr-identity.ts';
import { InMemoryAuthStore } from '../../src/auth/store.ts';
import { InMemoryAuthCache } from '../../src/auth/key-value-cache.ts';

function active(authUserId = 'alice', workspaceId = 'team', name = 'Alice') {
  return {
    active: true, status: 'active', authUserId, appUserId: 'app-' + authUserId, name, workspaces: [],
    workspace: { workspaceId, workspaceMemberId: 'member-' + authUserId, role: 'owner' },
  };
}

const team = { externalWorkspaceId: 'team' };
const unavailable = { status: 503, code: 'AUTH_UNAVAILABLE' };

function fixture(cache?: InMemoryAuthCache) {
  const requests: Array<{
    url: URL;
    init?: RequestInit;
    respond: (response: Response) => void;
  }> = [];
  function client(internalToken = 'test-service') {
    return new AmrIdentityClient({
      apiUrl: 'https://identity.example.test', internalToken, cache,
      logger: { warn() {} },
      fetcher(input, init) {
        const { promise, resolve } = Promise.withResolvers<Response>();
        requests.push({ url: new URL(String(input)), init, respond: resolve });
        return promise;
      },
    });
  }
  return { client, requests };
}

test('concurrent misses share one upstream read and only a validated success is cached', async () => {
  const cache = new InMemoryAuthCache();
  const { client, requests } = fixture(cache);
  const amr = client();
  const reads = Array.from({ length: 12 }, () => amr.lookupIdentity('alice', team));
  await setImmediate();
  assert.equal(requests.length, 1);
  requests[0]!.respond(Response.json(active()));
  const results = await Promise.all(reads);
  assert.ok(results.every(r => r.kind === 'ok' && r.data.authUserId === 'alice'));
  assert.deepEqual(await amr.lookupIdentity('alice', team), results[0]);
  assert.equal(requests.length, 1);
});

test('a failed flight rejects every waiter with 503, clears itself and permits the next call', async () => {
  const cache = new InMemoryAuthCache();
  const { client, requests } = fixture(cache);
  const amr = client();
  const failures = [1, 2, 3].map(() => assert.rejects(amr.lookupIdentity('alice', team), unavailable));
  await setImmediate();
  assert.equal(requests.length, 1);
  requests[0]!.respond(new Response(null, { status: 502 }));
  await Promise.all(failures);
  assert.equal(await cache.get(amrIdentityCacheKey('alice', 'team')), null);
  assert.equal(requests.length, 1);
  const next = amr.lookupIdentity('alice', team);
  await setImmediate();
  assert.equal(requests.length, 2);
  requests[1]!.respond(Response.json(active()));
  assert.equal((await next).kind, 'ok');
});

test('one service credential cannot combine accounts, workspace choices or delimiter collisions', async () => {
  const { client, requests } = fixture(new InMemoryAuthCache());
  const amr = client();
  const pairs = [
    ['alice', 'team'], ['bob', 'team'], ['alice', 'other'], ['alice', null],
    ['alice', 'default'], ['alice:team', 'other'], ['alice', 'team:other'],
  ] as const;
  const reads = pairs.map(([id, externalWorkspaceId]) => amr.lookupIdentity(id, { externalWorkspaceId }));
  await setImmediate();
  assert.equal(requests.length, pairs.length);
  for (const [i, [id, ws]] of pairs.entries()) {
    const request = requests[i]!;
    assert.equal(decodeURIComponent(request.url.pathname.split('/').at(-1)!), id);
    assert.equal(request.url.searchParams.get('workspaceId'), ws);
    request.respond(Response.json(active(id, ws ?? 'personal')));
  }
  for (const [i, result] of (await Promise.all(reads)).entries()) {
    assert.equal(result.kind, 'ok');
    const [id, ws] = pairs[i]!;
    assert.equal(result.data.authUserId, id);
    assert.equal(result.data.workspace?.workspaceId, ws ?? 'personal');
    assert.deepEqual(await amr.lookupIdentity(id, { externalWorkspaceId: ws }), result);
  }
  assert.equal(requests.length, pairs.length);
});

test('separate clients never share in-flight work across service credentials', async () => {
  const { client, requests } = fixture();
  const reads = ['first', 'second'].map(value => client(value).lookupIdentity('alice', team));
  assert.deepEqual(requests.map(r => new Headers(r.init?.headers).get('x-internal-token')), ['first', 'second']);
  requests[0]!.respond(Response.json(active()));
  requests[1]!.respond(Response.json({ active: false, authUserId: 'alice' }));
  assert.deepEqual((await Promise.all(reads)).map(r => r.kind), ['ok', 'inactive']);
});

test('a mismatched subject or workspace cannot reach waiters or populate the cache', async () => {
  for (const body of [active('bob'), active('alice', 'other'), { ...active(), authUserId: undefined }]) {
    const cache = new InMemoryAuthCache();
    const { client, requests } = fixture(cache);
    const amr = client();
    const failures = [1, 2].map(() => assert.rejects(amr.lookupIdentity('alice', team), unavailable));
    await setImmediate();
    assert.equal(requests.length, 1);
    requests[0]!.respond(Response.json(body));
    await Promise.all(failures);
    assert.equal(await cache.get(amrIdentityCacheKey('alice', 'team')), null);
  }
});

test('a cached response for another account or workspace never satisfies a lookup', async () => {
  for (const entry of [active('bob'), active('alice', 'other')]) {
    const cache = new InMemoryAuthCache();
    await cache.set(amrIdentityCacheKey('alice', 'team'), JSON.stringify(entry), 60);
    const { client, requests } = fixture(cache);
    const read = client().lookupIdentity('alice', team);
    await setImmediate();
    assert.equal(requests.length, 1);
    requests[0]!.respond(Response.json(active()));
    const result = await read;
    assert.equal(result.kind, 'ok');
    assert.equal(result.data.authUserId, 'alice');
    assert.equal(result.data.workspace?.workspaceId, 'team');
  }
});

test('strict reads share only with strict reads and keep redirect, content type and cache rules', async () => {
  const cache = new InMemoryAuthCache();
  const { client, requests } = fixture(cache);
  const amr = client();
  const strict = { ...team, strictGame: true };
  const regular = amr.lookupIdentity('alice', team);
  const failures = [1, 2].map(() => assert.rejects(amr.lookupIdentity('alice', strict), unavailable));
  await setImmediate();
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.init?.redirect, 'error');
  requests[0]!.respond(new Response(JSON.stringify(active())));
  requests[1]!.respond(new Response(JSON.stringify(active())));
  await Promise.all(failures);
  assert.equal((await regular).kind, 'ok');
  const read = amr.lookupIdentity('alice', strict);
  assert.equal(requests.length, 3);
  requests[2]!.respond(Response.json(active('bob')));
  assert.equal((await read).kind, 'inactive');
  assert.deepEqual(await amr.lookupIdentity('alice', team), await regular);
});

test('each bypass starts a fresh read and a late success cannot undo a newer revocation', async () => {
  const cache = new InMemoryAuthCache();
  const { client, requests } = fixture(cache);
  const amr = client();
  const earlier = amr.lookupIdentity('alice', team);
  await setImmediate();
  const refresh = { ...team, bypassCache: true };
  const first = amr.lookupIdentity('alice', refresh);
  const latest = amr.lookupIdentity('alice', refresh);
  assert.equal(requests.length, 3);
  requests[2]!.respond(Response.json({ active: false, status: 'banned', authUserId: 'alice' }));
  assert.equal((await latest).kind, 'inactive');
  for (const i of [1, 0]) requests[i]!.respond(Response.json(active()));
  await Promise.all([earlier, first]);
  assert.equal(await cache.get(amrIdentityCacheKey('alice', 'team')), null);
  const recheck = amr.lookupIdentity('alice', team);
  await setImmediate();
  assert.equal(requests.length, 4);
  requests[3]!.respond(Response.json({ error: 'workspace_not_found' }, { status: 404 }));
  assert.equal((await recheck).kind, 'workspace_not_found');
});

test('bypass ignores cached success and refreshes it while strict bypass never reads or writes it', async () => {
  const cache = new InMemoryAuthCache();
  await cache.set(amrIdentityCacheKey('alice', 'team'), JSON.stringify(active()), 60);
  const { client, requests } = fixture(cache);
  const amr = client();
  const bypass = { ...team, bypassCache: true };
  const fresh = amr.lookupIdentity('alice', bypass);
  const strict = [1, 2].map(() => amr.lookupIdentity('alice', { ...bypass, strictGame: true }));
  assert.equal(requests.length, 3);
  requests[0]!.respond(Response.json(active('alice', 'team', 'Updated')));
  const updated = await fresh;
  assert.equal(updated.kind, 'ok');
  assert.equal(updated.data.name, 'Updated');
  for (const i of [1, 2]) requests[i]!.respond(Response.json(active()));
  await Promise.all(strict);
  assert.deepEqual(await amr.lookupIdentity('alice', team), updated);
});

test('cancelling a leader or follower detaches only its wait, including a pre-aborted signal', async () => {
  for (const leader of [true, false]) {
    const { client, requests } = fixture();
    const amr = client();
    const controller = new AbortController();
    const cancellable = () => amr.lookupIdentity('alice', { ...team, signal: controller.signal });
    const survivor = () => amr.lookupIdentity('alice', team);
    const [first, second] = leader ? [cancellable(), survivor()] : [survivor(), cancellable()];
    controller.abort();
    await assert.rejects(leader ? first : second, { name: 'AbortError' });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.init?.signal?.aborted, false);
    requests[0]!.respond(Response.json(active()));
    assert.equal((await (leader ? second : first)).kind, 'ok');
    await assert.rejects(cancellable(), { name: 'AbortError' });
    assert.equal(requests.length, 1);
  }
});

test('all waiters observe one upstream timeout with no retry or cached failure', async () => {
  const cache = new InMemoryAuthCache();
  let calls = 0;
  const client = new AmrIdentityClient({
    apiUrl: 'https://identity.example.test', internalToken: 'test-service', cache, timeoutMs: 5,
    logger: { warn() {} },
    async fetcher(_input, init) {
      if (++calls === 1) await delay(1_000, undefined, { signal: init!.signal! });
      return Response.json(active());
    },
  });
  await Promise.all([1, 2, 3].map(() => assert.rejects(client.lookupIdentity('alice', team), unavailable)));
  assert.equal(calls, 1);
  assert.equal(await cache.get(amrIdentityCacheKey('alice', 'team')), null);
  assert.equal((await client.lookupIdentity('alice', team)).kind, 'ok');
  assert.equal(calls, 2);
});

test('old completion cannot detach a newer group after a forced lookup', async () => {
  const { client, requests } = fixture();
  const amr = client();
  const old = amr.lookupIdentity('alice', team);
  const refresh = amr.lookupIdentity('alice', { ...team, bypassCache: true });
  const current = amr.lookupIdentity('alice', team);
  assert.equal(requests.length, 3);
  requests[0]!.respond(Response.json(active()));
  await old;
  const follower = amr.lookupIdentity('alice', team);
  assert.equal(requests.length, 3);
  requests[1]!.respond(Response.json({ active: false, authUserId: 'alice' }));
  requests[2]!.respond(Response.json({ error: 'workspace_not_found' }, { status: 404 }));
  assert.equal((await refresh).kind, 'inactive');
  assert.equal((await current).kind, 'workspace_not_found');
  assert.deepEqual(await follower, await current);
});

test('a shared account read preserves each local session and token scope ceiling', async () => {
  const { client, requests } = fixture();
  const amr = client();
  const store = new InMemoryAuthStore();
  const local = {
    userId: 'local', workspaceId: 'local-team', authUserId: 'alice', externalWorkspaceId: 'team',
    authMode: 'oidc', role: 'owner', scopes: ['projects:read'],
  } as const;
  const session = amr.verifyAndEnrichAuthContext(store, { ...local, authMethod: 'session_cookie', sessionId: 'session' });
  const token = amr.verifyAndEnrichAuthContext(store, { ...local, authMethod: 'pat', tokenId: 'token' });
  await setImmediate();
  assert.equal(requests.length, 1);
  const headers = new Headers(requests[0]!.init?.headers);
  assert.equal(headers.has('cookie'), false);
  assert.equal(headers.has('authorization'), false);
  const body = active();
  requests[0]!.respond(Response.json({ ...body, workspace: { ...body.workspace, effectiveWriteAccess: 'writable' } }));
  const [browser, pat] = await Promise.all([session, token]);
  assert.ok(browser.scopes.includes('workspace:admin'));
  assert.equal(browser.sessionId, 'session');
  assert.deepEqual(pat.scopes, ['projects:read']);
  assert.equal(pat.tokenId, 'token');
  assert.equal(pat.sessionId, undefined);
});
