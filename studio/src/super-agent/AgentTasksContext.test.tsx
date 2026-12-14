// @vitest-environment happy-dom
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { cleanupMounted, mountHost } from '../components/ui/mountHost.testHelpers';
import { AgentTasksProvider } from './AgentTasksContext';

const { owner, list } = vi.hoisted(() => ({ owner: vi.fn(() => 'account'), list: vi.fn() }));
vi.mock('../utils/cloudRuntime', () => ({ isKnownCloudGuest: () => false, useIsKnownCloudGuest: () => false }));
vi.mock('./useReadTaskResults', () => ({ useReadTaskResults: () => ({}) }));
vi.mock('./superAgentClient', () => ({
  superAgentCacheOwner: owner,
  subscribeSuperAgentCacheOwner: () => () => {},
  listSuperAgentChats: list,
  peekCachedSuperAgentChatList: () => undefined,
  peekCachedSuperAgentExternalTasks: () => undefined,
}));

it.each(['resolved', 'rejected'])('ignores a %s refresh after the task provider releases its owner', async (outcome) => {
  const request = Promise.withResolvers<unknown>();
  list.mockReturnValueOnce(request.promise);
  mountHost(<AgentTasksProvider activeChatId={null}><div /></AgentTasksProvider>);
  cleanupMounted();
  expect(list).toHaveBeenCalled();
  owner.mockClear();
  await act(async () => {
    if (outcome === 'resolved') request.resolve({ conversations: [] });
    else request.reject(new Error('The previous mount ended'));
  });
  expect(owner).not.toHaveBeenCalled();
});
