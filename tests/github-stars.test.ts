import assert from 'node:assert/strict';
import test from 'node:test';
import { createGithubStarsRelay } from '../gateway/github-stars.ts';

test('relay reads GitHub once per refresh window for every caller', async () => {
  let now = 1_000_000;
  const calls: Array<{ url: string; auth?: string }> = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: (init?.headers as Record<string, string>)?.Authorization });
    return Response.json({ stargazers_count: 111646 + calls.length });
  }) as typeof fetch;
  const read = createGithubStarsRelay({ fetcher, now: () => now, token: 'tkn' });
  const [a, b] = await Promise.all([read(), read()]);
  assert.equal(a?.stars, 111647);
  assert.equal(b?.stars, 111647);
  assert.equal(a?.repository, 'nexu-io/open-design');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.github.com/repos/nexu-io/open-design');
  assert.equal(calls[0].auth, 'Bearer tkn');
  now += 4 * 60_000;
  assert.equal((await read())?.stars, 111647);
  now += 61_000;
  assert.equal((await read())?.stars, 111648);
  assert.equal(calls.length, 2);
});

test('relay keeps the last count when GitHub fails and is empty before the first success', async () => {
  let now = 1_000_000;
  let status = 403;
  const fetcher = (async () => (status === 200 ? Response.json({ stargazers_count: 5 }) : new Response('', { status }))) as typeof fetch;
  const read = createGithubStarsRelay({ fetcher, now: () => now, token: '' });
  assert.equal(await read(), null);
  status = 200;
  now += 30_000;
  assert.equal(await read(), null, 'waits out the failure cooldown');
  now += 31_000;
  assert.equal((await read())?.stars, 5);
  status = 500;
  now += 6 * 60_000;
  assert.equal((await read())?.stars, 5);
});

test('relay rejects invalid counts', async () => {
  const fetcher = (async () => Response.json({ stargazers_count: '12' })) as typeof fetch;
  assert.equal(await createGithubStarsRelay({ fetcher, token: '' })(), null);
});
