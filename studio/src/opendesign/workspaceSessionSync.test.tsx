// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useCloudWorkspaceSession } from '../../../packages/opendesign-studio/src/components/cloud/useCloudWorkspaceSession';
import { cleanupMounted, mountHost } from '../components/ui/mountHost.testHelpers';
import { resetAccountSummaryCacheForTest, useAccountSummary } from '../motion/AccountSettings';
import { clearPrivateSwrCache, getPrivateSwrIdentity, setPrivateSwrIdentity } from '../motion/swrCache';
import { AgentTasksProvider, useOptionalAgentTasks } from '../super-agent/AgentTasksContext';
import { clearSuperAgentCache, superAgentCacheOwner } from '../super-agent/superAgentClient';
import { setClientCacheOverrideForTest } from '../utils/clientCacheMode';
import { setCachedCloudDisklessMode, setCloudAuthHint } from '../utils/cloudRuntime';

afterEach(() => {
  cleanupMounted();
  vi.unstubAllGlobals();
  resetAccountSummaryCacheForTest();
  setCachedCloudDisklessMode(null);
  setClientCacheOverrideForTest(null);
  clearPrivateSwrCache();
  clearSuperAgentCache();
});

const personal = { workspaceId: 'personal', workspaceMemberId: 'member-a' };
const team = { workspaceId: 'team', workspaceMemberId: 'member-b' };

async function mountSession(options: { deny?: boolean; teamList?: Promise<void> } = {}) {
  setCachedCloudDisklessMode(true);
  setCloudAuthHint('authenticated');
  setClientCacheOverrideForTest(true);
  setPrivateSwrIdentity({ userId: 'user', workspaceId: 'local-personal' });

  let active = personal.workspaceId;
  const listReads: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : String(input), location.origin).pathname;
    if (path === '/api/design/workspaces/select') {
      if (options.deny) return new Response(null, { status: 403 });
      active = JSON.parse(String(init?.body)).workspaceId;
      return Response.json({ ok: true, activeWorkspaceId: active });
    }
    if (path === '/api/design/session') {
      return Response.json({
        authenticated: true, user: { appUserId: 'user' }, activeWorkspaceId: active,
        workspaces: [personal, team],
      });
    }
    if (path === '/motion-api/account/summary') {
      return Response.json({
        authenticated: true, authMode: 'oidc', user: { id: 'user', email: 'user@example.test' },
        activeWorkspace: { id: 'local-' + active, name: active, slug: active, role: 'owner' },
      });
    }
    if (path === '/cloud-api/super-agent/chats') {
      const workspace = active;
      listReads.push(workspace);
      if (workspace === team.workspaceId) await options.teamList;
      return Response.json({ conversations: [{ id: 'chat-' + workspace, state: 'idle', updatedAt: 100 }] });
    }
    throw new Error('Unexpected request: ' + path);
  });

  let session!: ReturnType<typeof useCloudWorkspaceSession>;
  function Workspace() {
    useAccountSummary({ eager: false });
    session = useCloudWorkspaceSession();
    const tasks = useOptionalAgentTasks();
    return <div>{tasks?.conversations.map(chat => chat.id).join(',')}</div>;
  }
  const sidebar = mountHost(<AgentTasksProvider activeChatId={null}><Workspace /></AgentTasksProvider>);
  await act(async () => {});
  expect(sidebar.textContent).toBe('chat-personal');
  return {
    sidebar, listReads,
    workspace: () => session.runtime?.context?.workspaceId,
    select: (target: typeof team) => session.select(target),
  };
}

it('refreshes cached SuperAgent tasks and the shell identity on each successful design workspace switch', async () => {
  const app = await mountSession();
  for (const target of [team, personal]) {
    await act(async () => { await app.select(target); });
    expect(app.workspace()).toBe(target.workspaceId);
    expect(getPrivateSwrIdentity()).toBe('user:local-' + target.workspaceId);
    expect(app.sidebar.textContent).toBe('chat-' + target.workspaceId);
  }
});

it('hides old tasks during a switch and ignores late results after switching back', async () => {
  const teamList = Promise.withResolvers<void>();
  const app = await mountSession({ teamList: teamList.promise });
  await act(async () => { await app.select(team); });
  expect(app.listReads).toContain('team');
  expect(app.sidebar.textContent).toBe('');
  await act(async () => { await app.select(personal); });
  expect(app.sidebar.textContent).toBe('chat-personal');
  await act(async () => { teamList.resolve(); });
  expect(app.sidebar.textContent).toBe('chat-personal');
});

it('keeps the original tasks and cache owner when the server rejects a switch', async () => {
  const app = await mountSession({ deny: true });
  const originalOwner = superAgentCacheOwner();
  await act(async () => { await expect(app.select(team)).rejects.toMatchObject({ status: 403 }); });
  expect(superAgentCacheOwner()).toBe(originalOwner);
  expect(app.listReads).toEqual(['personal']);
  expect(app.workspace()).toBe('personal');
  expect(app.sidebar.textContent).toBe('chat-personal');
});
