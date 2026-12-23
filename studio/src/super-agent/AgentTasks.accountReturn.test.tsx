// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { resetAccountSummaryCacheForTest, useAccountSummary } from '../motion/AccountSettings';
import { returnToTab } from '../motion/accountReturnTest';
import { setPrivateSwrIdentity } from '../motion/swrCache';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { AgentTasksProvider, useOptionalAgentTasks } from './AgentTasksContext';

function TaskTitles() {
  const tasks = useOptionalAgentTasks()!;
  useAccountSummary({ recheckOnReturn: true });
  return <div>{tasks.conversations.map(chat => chat.title)}</div>;
}

it.each(['switch', 'logout'])('discards a late task list after a verified %s', async outcome => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const meta = document.createElement('meta');
  meta.name = 'openmotion-auth';
  meta.content = 'authenticated';
  document.head.append(meta);
  setCachedCloudDisklessMode(true);
  setPrivateSwrIdentity({ userId: 'first', workspaceId: 'default' });
  const host = document.createElement('div');
  const root = createRoot(host);
  let owner = 'first';
  const delayed = Promise.withResolvers<Response>();
  let delay = false;
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    if (input.endsWith('/chats')) {
      if (delay) { delay = false; return delayed.promise; }
      return Response.json({ conversations: [{ id: owner, title: owner + ' task' }] });
    }
    if (input === '/auth/me' && outcome === 'logout') return Response.json({ errorCode: 'auth_required' }, { status: 401 });
    return Response.json({ authenticated: true, user: { id: owner }, activeWorkspace: { id: 'default' }, activeWorkspaceId: 'default' });
  }));
  try {
    await act(async () => root.render(<AgentTasksProvider activeChatId={null}><TaskTitles /></AgentTasksProvider>));
    expect(host.textContent).toBe('first task');
    delay = true;
    owner = 'second';
    await act(async () => { returnToTab(); });
    expect(delay).toBe(false);
    await act(async () => delayed.resolve(Response.json({ conversations: [{ id: 'old', title: 'late task' }] })));
    expect(host.textContent).toBe(outcome === 'switch' ? 'second task' : '');
  } finally {
    act(() => root.unmount());
    setPrivateSwrIdentity(null);
    resetAccountSummaryCacheForTest();
    setCachedCloudDisklessMode(null);
    meta.remove();
    vi.unstubAllGlobals();
  }
});
