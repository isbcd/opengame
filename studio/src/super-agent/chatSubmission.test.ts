import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { chatHeaders, manualSubmission } from '../../../shared/chat-submission';
import { bindChatAccount, captureChatSubmission } from '../motion/chatOwner';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { consumeSuperAgentHandoff, queueSuperAgentHandoff } from '../motion/superAgentHandoff';
import { createSuperAgentChat, enqueueSuperAgentMessage, startSuperAgentTurn } from './superAgentClient';

const bind = (userId: string, id: string) => bindChatAccount({
  state: 'signed-in', userId, activeWorkspace: { id },
} as Parameters<typeof bindChatAccount>[0]);
const turn = { text: 'Keep this draft', requestId: 'first-turn' };
beforeEach(() => setCachedCloudDisklessMode(true));
afterEach(() => {
  vi.unstubAllGlobals();
  bindChatAccount(null);
  setCachedCloudDisklessMode(null);
});

it.each([['second', 'shared'], ['first', 'other']])('pins Home through a queued handoff and fallback turn for %s/%s', async (user, workspace) => {
  bind('first', 'shared');
  queueSuperAgentHandoff({ prompt: turn.text, autoSend: true });
  const sent: Headers[] = [];
  const created = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    sent.push(new Headers(init.headers));
    if (sent.length === 1) return created.promise;
    return Response.json({ code: 'DRAFT_OWNER_MISMATCH', current: { user, workspace } }, { status: 409 });
  }));
  const draft = consumeSuperAgentHandoff()!.submission;
  const request = createSuperAgentChat({ turn }, draft);
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  bind(user, workspace);
  created.resolve(Response.json({ conversation: { id: 'chat' } }));
  await expect(request).rejects.toMatchObject({ status: 409 });
  await expect(enqueueSuperAgentMessage('chat', turn, draft)).rejects.toMatchObject({ status: 409 });
  expect(sent.map(h => [h.get('x-studio-draft-user-id'), h.get('x-studio-draft-workspace-id')]))
    .toEqual(Array(3).fill(['first', 'shared']));
});

it('binds the first guest login once and requires an explicit send to accept another account', async () => {
  const draft = captureChatSubmission()!;
  bind('first', 'shared');
  bind('second', 'shared');
  draft.retry = { user: 'second', workspace: 'shared' };
  expect((await chatHeaders(draft))['x-studio-draft-user-id']).toBe('first');
  expect((await chatHeaders(manualSubmission(draft)))['x-studio-draft-user-id']).toBe('second');
  expect((await chatHeaders(draft))['x-studio-draft-user-id']).toBe('first');
});

it('retries a cold account read without repeating the write', async () => {
  const fetch = vi.fn().mockRejectedValueOnce(new TypeError('Offline'))
    .mockResolvedValueOnce(Response.json({ authenticated: true, user: { id: 'first' }, activeWorkspace: { id: 'shared' } }))
    .mockResolvedValueOnce(Response.json({}));
  vi.stubGlobal('fetch', fetch);
  await startSuperAgentTurn('chat', turn, captureChatSubmission());
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(new Headers(fetch.mock.calls[2][1].headers).get('x-studio-draft-user-id')).toBe('first');
});
