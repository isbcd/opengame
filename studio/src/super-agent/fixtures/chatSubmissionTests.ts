import * as skins from '../../motion/game/gameSkins';
import { act } from 'react';
import { expect, it, onTestFinished, vi } from 'vitest';
import { SUPER_AGENT_API, type SuperAgentChat } from '../../../../shared/super-agent';
import { setCachedCloudDisklessMode } from '../../utils/cloudRuntime';
import { setPrivateSwrIdentity } from '../../motion/swrCache';
import { bindChatAccount, captureChatSubmission } from '../../motion/chatOwner';
import { queueSuperAgentHandoff } from '../../motion/superAgentHandoff';

export function registerChatSubmissionTests(
  getContainer: () => HTMLDivElement,
  getComposerEditor: (element: ParentNode) => HTMLElement,
  setup: () => {
    handoffChat: SuperAgentChat;
    unmount: () => PromiseLike<unknown>;
    render: (id: string | null) => PromiseLike<unknown>;
    createStarted: () => boolean;
    settleCreate: (response: Response) => void;
    onChatIdChange: unknown;
  },
) {
  it('keeps the click owner and prompt when the account changes while waiting for a save', async () => {
    const harness = setup();
    const gameId = 'pending-copy';
    const chat = harness.handoffChat;
    const prompt = 'Original edit';
    chat.artifacts = [{ id: 'game:' + gameId, kind: 'game-project', projectId: gameId, title: 'Copy', createdAt: 1, updatedAt: 1 }];
    chat.messages = [{ id: 'original', role: 'user', text: prompt, createdAt: 1 }];
    const save = Promise.withResolvers<undefined>();
    const flush = vi.spyOn(skins, 'flushPendingRemixSaves').mockReturnValue(save.promise);
    const bind = (userId: string) => bindChatAccount({
      state: 'signed-in', userId, activeWorkspace: { id: 'shared' },
    } as Parameters<typeof bindChatAccount>[0]);
    setCachedCloudDisklessMode(true);
    bind('first');
    skins.startAgentEdit(gameId, { prompt, kind: 'gameplay' });
    skins.finishAgentEdit(gameId);
    onTestFinished(() => { skins.clearAgentEdit(gameId); bindChatAccount(null); setCachedCloudDisklessMode(null); });
    const fallback = globalThis.fetch;
    const writes: string[][] = [];
    globalThis.fetch = async (input, init) => {
      const path = SUPER_AGENT_API + '/chats/' + chat.id;
      if (String(input) === path) return Response.json({ conversation: chat });
      if (String(input) === path + '/turn' && init?.method === 'POST') {
        writes.push([new Headers(init.headers).get('x-studio-draft-user-id')!, JSON.parse(String(init.body)).text]);
        if (writes.length > 1) return Response.json({ conversation: chat });
        return Response.json({ code: 'DRAFT_OWNER_MISMATCH', current: {
          user: 'second', workspace: 'shared', label: 'Second',
        } }, { status: 409 });
      }
      return fallback(input, init);
    };
    await harness.render(chat.id);
    const button = await vi.waitFor(() => {
      const action = getContainer().querySelector<HTMLButtonElement>('[data-testid="remix-again"]');
      expect(action).toBeTruthy();
      return action!;
    });
    const next = button.textContent!.trim();
    await act(async () => button.click());
    expect(flush).toHaveBeenCalledWith(gameId);
    expect(writes).toEqual([]);
    bind('second');
    await act(async () => save.resolve(undefined));
    await vi.waitFor(() => expect(writes).toEqual([['first', next]]));
    await vi.waitFor(() => expect(getComposerEditor(getContainer()).textContent).toBe(next));
    expect(document.body.textContent).toContain('Second');
    await act(async () => getContainer().querySelector<HTMLButtonElement>('.om-sa-send-btn')!.click());
    await vi.waitFor(() => expect(writes).toEqual([['first', next], ['second', next]]));
  });

  it.each(['account', 'workspace', 'copy handoff', 'open copy'])('keeps the brief when the %s changes during chat creation', async change => {
    const container = getContainer();
    const bind = (userId: string, id: string) => bindChatAccount({
      state: 'signed-in', userId, activeWorkspace: { id },
    } as Parameters<typeof bindChatAccount>[0]);
    const current = change !== 'workspace'
      ? { user: 'second', workspace: 'shared', label: 'Second' }
      : { user: 'first', workspace: 'other', label: 'First' };
    const harness = setup();
    const fallback = globalThis.fetch;
    const writes: string[][] = [];
    const bodies: string[] = [];
    globalThis.fetch = async (input, init) => {
      if (String(input).includes('/agent-runtimes')) return Response.json({
        deploymentMode: 'cloud', localDirectAvailable: false, defaultRuntimeId: 'service:pilot',
        runtimes: [{ id: 'service:pilot', kind: 'remote-service', status: 'online', name: 'Cloud', runnableAgentIds: ['codex'],
          agents: [{ id: 'codex', label: 'Codex', installed: true, auth: 'signed-in', models: [{ id: 'gpt-5', label: 'GPT-5' }] }] }],
      });
      if (init?.method === 'POST' && String(input).startsWith(SUPER_AGENT_API + '/chats')) {
        const headers = new Headers(init.headers);
        const body = JSON.parse(String(init.body));
        bodies.push(String(init.body));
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
    const open = change === 'open copy';
    const copy = open || change === 'copy handoff';
    queueSuperAgentHandoff({ autoSend: !open, submission: captureChatSubmission(), prompt, requestId: 'stable',
      ...(copy ? {
        mode: 'game' as const, hiddenInstructions: 'Edit private-copy',
        initialArtifact: { kind: 'game-project' as const, projectId: 'private-copy' },
        attachments: [{ kind: 'game-project' as const, id: 'private-copy', title: 'Copy' }],
      } : {}),
    });
    await harness.render(null);
    await vi.waitFor(() => expect(harness.createStarted()).toBe(true));
    if (!copy) {
      bind(current.user, current.workspace);
      await act(async () => { setPrivateSwrIdentity({ userId: current.user, workspaceId: current.workspace }); });
    }
    await act(async () => harness.settleCreate(Response.json({
      code: change !== 'workspace' ? 'DRAFT_OWNER_MISMATCH' : 'DRAFT_WORKSPACE_MISMATCH', current,
    }, { status: 409 })));
    await vi.waitFor(() => expect(getComposerEditor(container).textContent).toBe(prompt));
    expect(writes).toEqual([['first', 'shared', open ? undefined : prompt]]);
    await vi.waitFor(() => expect(document.body.textContent).toContain(change !== 'workspace' ? 'Second' : 'Your workspace changed'));
    if (change === 'workspace') {
      await harness.unmount();
      await harness.render(null);
      await vi.waitFor(() => expect(getComposerEditor(container).textContent).toBe(prompt));
      expect(writes).toHaveLength(1);
    }
    await act(async () => container.querySelector<HTMLButtonElement>('.om-sa-send-btn')!.click());
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]).toEqual([current.user, current.workspace, prompt]);
    if (copy) {
      expect(bodies[0]).toContain('private-copy');
      expect(bodies[1]).not.toContain('private-copy');
    }
    expect(harness.onChatIdChange).toHaveBeenCalledTimes(1);
  });
}
