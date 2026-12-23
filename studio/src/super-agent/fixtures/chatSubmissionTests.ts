import { act } from 'react';
import { expect, it, onTestFinished, vi } from 'vitest';
import { SUPER_AGENT_API, type SuperAgentChat } from '../../../../shared/super-agent';
import { setCachedCloudDisklessMode } from '../../utils/cloudRuntime';
import { setPrivateSwrIdentity } from '../../motion/swrCache';
import { bindChatAccount } from '../../motion/chatOwner';
import { queueSuperAgentHandoff } from '../../motion/superAgentHandoff';

export function registerChatSubmissionTests(
  getContainer: () => HTMLDivElement,
  getComposerEditor: (element: ParentNode) => HTMLElement,
  setup: () => {
    handoffChat: SuperAgentChat;
    unmount: () => PromiseLike<unknown>;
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
        if (writes.length > 1) return Response.json({ conversation: harness.handoffChat, turnStarted: true });
      }
      return fallback(input, init);
    };
    onTestFinished(() => { bindChatAccount(null); setPrivateSwrIdentity(null); setCachedCloudDisklessMode(null); });
    setCachedCloudDisklessMode(true);
    bind('first', 'shared');
    setPrivateSwrIdentity({ userId: 'first', workspaceId: 'shared' });
    const prompt = 'Keep this brief';
    queueSuperAgentHandoff({ autoSend: true, prompt, requestId: 'stable' });
    await harness.render(null);
    await vi.waitFor(() => expect(harness.createStarted()).toBe(true));
    bind(current.user, current.workspace);
    await act(async () => { setPrivateSwrIdentity({ userId: current.user, workspaceId: current.workspace }); });
    await act(async () => harness.settleCreate(Response.json({
      code: change === 'account' ? 'DRAFT_OWNER_MISMATCH' : 'DRAFT_WORKSPACE_MISMATCH', current,
    }, { status: 409 })));
    await vi.waitFor(() => expect(getComposerEditor(container).textContent).toBe(prompt));
    expect(writes).toEqual([['first', 'shared', prompt]]);
    expect(document.body.textContent).toContain(change === 'account' ? 'Second' : 'Your workspace changed');
    if (change === 'workspace') {
      await harness.unmount();
      await harness.render(null);
      await vi.waitFor(() => expect(getComposerEditor(container).textContent).toBe(prompt));
      expect(writes).toHaveLength(1);
    }
    await act(async () => container.querySelector<HTMLButtonElement>('.om-sa-send-btn')!.click());
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]).toEqual([current.user, current.workspace, prompt]);
    expect(harness.onChatIdChange).toHaveBeenCalledTimes(1);
  });
}
