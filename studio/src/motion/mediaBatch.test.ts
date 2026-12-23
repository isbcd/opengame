// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { createChatOwners, manualSubmission, type ChatSubmission } from '../../../shared/chat-submission';
import { translate, type Translate } from '../i18n/messages';
import { submitMediaBatch, type PendingBatch } from './mediaBatch';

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
  const click = (submission: ChatSubmission = owners.capture()) => submitMediaBatch(pending, submission, t, input, count);
  const first = owners.capture();
  expect((await click(first)).conflict?.message).toContain('second account');
  await click(manualSubmission(first));
  expect(calls[count].user).toBe('second');
  if (failure === 'change again') {
    session = 'third';
    const stale = owners.capture();
    const { conflict } = await click(stale);
    expect(conflict?.message).toContain('third account');
    expect(conflict?.message).toContain('second account');
    expect(stale.retry).toBeUndefined();
    expect(jobs.size).toBe(0);
    session = 'second';
  }
  expect((await click()).createdJobs).toHaveLength(1);
  expect(calls.slice(count + 1)).toEqual(Array(failure === 'change again' ? 2 : 1).fill(calls[count]));
  expect(jobs.size).toBe(count);
  expect(pending.current).toBeNull();
});
