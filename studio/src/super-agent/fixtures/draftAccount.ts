import { act } from 'react';
import { expect, onTestFinished, vi } from 'vitest';
import type { SuperAgentChat } from '../../../../shared/super-agent';

export async function verifyChatOwner(sampleChat: SuperAgentChat, render: (id: string, change: () => void) => Promise<unknown>) {
  const chatId = sampleChat.id;
  const { bindDraftAccount } = await import('../../motion/draftSubmission');
  const bind = (userId: string) => bindDraftAccount({ state: 'signed-in', userId, activeWorkspace: { id: 'team' } } as Parameters<typeof bindDraftAccount>[0]);
  onTestFinished(() => bindDraftAccount(null));
  const stream = vi.spyOn(await import('../ConversationStream'), 'ConversationStream');
  const original = globalThis.fetch;
  const patch = Promise.withResolvers<Response>();
  const calls: Headers[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/' + chatId) && init?.method === 'PATCH') return patch.promise;
    if (url.endsWith('/turn')) {
      calls.push(new Headers(init?.headers));
      return Response.json({ code: 'DRAFT_OWNER_MISMATCH', error: 'Your session has expired. Sign in again to continue.' }, { status: 409 });
    }
    return original(input, init);
  });
  bind('alice');
  await render(chatId, vi.fn());
  const props = stream.mock.calls.at(-1)![0];
  expect(props.chat?.id).toBe(chatId);
  await act(async () => {
    const sending = props.onSend('Private text', { initialArtifact: { id: 'new-artifact', kind: 'web' } });
    bind('bob');
    patch.resolve(Response.json({ conversation: sampleChat }));
    expect(await sending).toBe(false);
  });
  expect(calls).toHaveLength(1);
  expect(calls[0].get('x-studio-draft-user-id')).toBe('alice');
  expect(calls[0].get('x-studio-draft-workspace-id')).toBe('team');
}
