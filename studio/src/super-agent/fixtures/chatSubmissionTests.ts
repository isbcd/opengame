import { act } from 'react';
import { expect, it, onTestFinished, vi } from 'vitest';
import { SUPER_AGENT_API, type SuperAgentChat } from '../../../../shared/super-agent';
import { setCachedCloudDisklessMode } from '../../utils/cloudRuntime';
import { bindChatAccount } from '../../motion/chatOwner';
import { queueSuperAgentHandoff } from '../../motion/superAgentHandoff';

export function registerChatSubmissionTests(
  getContainer: () => HTMLDivElement,
  getComposerEditor: (element: ParentNode) => HTMLElement,
  setup: () => {
    handoffChat: SuperAgentChat;
    render: (id: null) => PromiseLike<unknown>;
    createStarted: () => boolean;
    settleCreate: (response: Response) => void;
    onChatIdChange: unknown;
  },
) {
  it.each(['account', 'workspace'])('keeps the brief when the %s changes during chat creation', async change => {
    const container = getContainer();
    const bind = (userId: string, id: string) => bindChatAccount({
      state: 'signed-in', userId, activeWorkspace: { id },
    } as Parameters<typeof bindChatAccount>[0]);
    const current = change === 'account'
      ? { user: 'second', workspace: 'shared', label: 'Second' }
      : { user: 'first', workspace: 'other', label: 'First' };
    const harness = setup();
    const fallback = globalThis.fetch;
    const writes: string[][] = [];
    globalThis.fetch = async (input, init) => {
      if (String(input).includes('/agent-runtimes')) return Response.json({
        deploymentMode: 'cloud', localDirectAvailable: false, defaultRuntimeId: 'service:pilot',
        runtimes: [{ id: 'service:pilot', kind: 'remote-service', status: 'online', name: 'Cloud', runnableAgentIds: ['codex'],
          agents: [{ id: 'codex', label: 'Codex', installed: true, auth: 'signed-in', models: [{ id: 'gpt-5', label: 'GPT-5' }] }] }],
      });
      if (init?.method === 'POST' && String(input).startsWith(SUPER_AGENT_API + '/chats')) {
        const headers = new Headers(init.headers);
        const body = JSON.parse(String(init.body));
        writes.push([headers.get('x-studio-draft-user-id')!, headers.get('x-studio-draft-workspace-id')!, (body.turn ?? body).text]);
        if (writes.length === 2) return Response.json({
          code: change === 'account' ? 'DRAFT_OWNER_MISMATCH' : 'DRAFT_WORKSPACE_MISMATCH', current,
        }, { status: 409 });
        if (writes.length > 2) return Response.json({ conversation: harness.handoffChat, turnStarted: true });
      }
      return fallback(input, init);
    };
    onTestFinished(() => { bindChatAccount(null); setCachedCloudDisklessMode(null); });
    setCachedCloudDisklessMode(true);
    bind('first', 'shared');
    const prompt = 'Keep this brief';
    queueSuperAgentHandoff({ autoSend: true, prompt, requestId: 'stable' });
    await harness.render(null);
    await vi.waitFor(() => expect(harness.createStarted()).toBe(true));
    bind(current.user, current.workspace);
    await act(async () => harness.settleCreate(Response.json({ conversation: harness.handoffChat })));
    await vi.waitFor(() => expect(getComposerEditor(container).textContent).toBe(prompt));
    expect(writes).toEqual(Array(2).fill(['first', 'shared', prompt]));
    expect(document.body.textContent).toContain(change === 'account' ? 'Second' : 'Your workspace changed');
    if (change === 'account') {
      await act(async () => container.querySelector<HTMLButtonElement>('.om-sa-send-btn')!.click());
      await vi.waitFor(() => expect(writes).toHaveLength(3));
      expect(writes[2]).toEqual(['second', 'shared', prompt]);
      expect(harness.onChatIdChange).toHaveBeenCalledTimes(1);
    }
  });
}
