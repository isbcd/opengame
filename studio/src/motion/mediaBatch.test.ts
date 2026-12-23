// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { createChatOwners } from '../../../shared/chat-submission';
import { translate, type Translate } from '../i18n/messages';
import { mediaBatchClick, type PendingBatch } from './mediaBatch';

const t: Translate = (message, values) => translate('en', message, values);
afterEach(() => { vi.unstubAllGlobals(); });

it.each([
  ['image', 4, 'drop'], ['image', 4, 'lost'], ['image', 4, '503'],
  ['image', 1, 'drop'], ['audio', 1, 'lost'], ['audio', 1, '503'],
  ['video', 1, 'change again'],
] as const)('checks only the confirmed %s owner’s unresolved item (%i, %s)', async (modality, count, failure) => {
  const owners = createChatOwners();
  owners.update('first', 'shared');
  const pending: { current: PendingBatch | null } = { current: null };
  const input = { action: 'generate', prompt: 'Preserve this', modality, parameters: { seed: 13 } };
  const calls: { user: string | null; args: Record<string, unknown> }[] = [];
  const jobs = new Set<string>();
  let session = 'second';
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const user = new Headers(init.headers).get('x-studio-draft-user-id');
    const args = JSON.parse(String(init.body)).arguments;
    calls.push({ user, args });
    if (user !== session && calls.length > count - 1) {
      return Response.json({ code: 'DRAFT_OWNER_MISMATCH', applied: false,
        current: { user: session, workspace: 'shared', label: session + ' account' } }, { status: 409 });
    }
    if (calls.length === count + 1) {
      if (failure === '503') return Response.json({}, { status: 503 });
      if (failure === 'lost') jobs.add(args.requestId);
      throw new TypeError('Disconnected');
    }
    jobs.add(args.requestId);
    return Response.json({ job: { id: args.requestId } });
  });
  const capture = vi.fn(() => owners.capture());
  const click = () => mediaBatchClick(pending, t, null, capture).batch(input, count);
  expect((await click()).conflict?.message).toContain('second account');
  await click();
  expect(calls[count].user).toBe('second');
  if (failure === 'change again') {
    session = 'third';
    const { conflict } = await click();
    expect(conflict?.message).toContain('third account');
    expect(conflict?.message).toContain('second account');
    expect(jobs.size).toBe(0);
    session = 'second';
  }
  expect((await click()).createdJobs).toHaveLength(1);
  expect(calls.slice(count + 1)).toEqual(Array(failure === 'change again' ? 2 : 1).fill(calls[count]));
  expect(jobs.size).toBe(count);
  expect(capture).toHaveBeenCalledOnce();
  expect(pending.current).toBeNull();
});

it.each(['image', 'video'])('keeps both an unknown and a refused %s item on the confirmed account', async modality => {
  const owners = createChatOwners();
  owners.update('a', 'one');
  const pending: { current: PendingBatch | null } = { current: null };
  const calls: { user: string | null; args: Record<string, unknown> }[] = [];
  const click = (prompt = 'Original') => mediaBatchClick(pending, t, null, () => owners.capture())
    .batch({ action: 'generate', modality, prompt }, 4);
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    calls.push({ user: new Headers(init.headers).get('x-studio-draft-user-id'), args: JSON.parse(String(init.body)).arguments });
    const n = calls.length;
    if (n === 3 || n === 4 || n === 7 || n === 8) {
      const user = n < 5 ? 'b' : 'a';
      return Response.json({ code: 'DRAFT_OWNER_MISMATCH',
        current: { user, workspace: user === 'b' ? 'two' : 'one', label: user + ' account' } }, { status: 409 });
    }
    if (n === 5) throw new TypeError('Disconnected');
    if (n === 6) return Response.json({ applied: false }, { status: 503 });
    return Response.json({ job: { id: String(n) } });
  });
  expect((await click()).conflict?.message).toContain('b account');
  expect((await click()).conflict?.message).toContain('b account');
  const blocked = await click();
  expect(calls.slice(6).map(call => call.user)).toEqual(['b', 'b']);
  expect(blocked.conflict?.message).toContain('b account');
  expect(blocked.conflict?.message).not.toContain('charge its credits');
  expect((await click()).createdJobs).toHaveLength(2);
  expect(calls[8]).toEqual(calls[4]);
  expect(calls[9].user).toBe('b');
  expect(calls[9].args.requestId).not.toBe(calls[5].args.requestId);
  expect(pending.current).toBeNull();
  await click('Different');
  expect(calls.slice(10).map(call => call.user)).toEqual(Array(4).fill('a'));
});

it('never accepts an offer on automatic continuation or transfers it to edited input', async () => {
  const owners = createChatOwners();
  owners.update('first', 'shared');
  const pending: { current: PendingBatch | null } = { current: null };
  const create = () => mediaBatchClick(pending, t, null, () => owners.capture());
  const input = { prompt: 'Original', action: 'generate' };
  const writes: (string | null)[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    writes.push(new Headers(init.headers).get('x-studio-draft-user-id'));
    return Response.json({ code: 'DRAFT_OWNER_MISMATCH', current: { user: 'second', workspace: 'new', label: 'Second' } }, { status: 409 });
  });
  const first = create();
  await first.batch(input, 1);
  await expect(first.batch(input, 1)).rejects.toMatchObject({ name: 'AbortError' });
  await create().batch({ ...input, prompt: 'Edited' }, 1);
  expect(writes).toEqual(['first', 'first']);
});
