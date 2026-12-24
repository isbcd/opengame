// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest';
import { workspaceRetryKey } from '../../../shared/chat-submission';
import { readStorage, writeStorage } from '../gameHostBoundary/storage';
import { bindChatAccount } from '../motion/chatOwner';
import { setPrivateSwrIdentity } from '../motion/swrCache';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { takeWorkspaceRetry } from '../utils/chatConflict';

function publish(user?: string, workspace = 'next') {
  setPrivateSwrIdentity(user ? { userId: user, workspaceId: workspace } : null);
  bindChatAccount(user ? { state: 'signed-in', userId: user, activeWorkspace: { id: workspace } } as Parameters<typeof bindChatAccount>[0] : null);
}

const save = () => writeStorage('session', workspaceRetryKey, JSON.stringify({
  user: 'first', workspace: 'next', text: 'private brief', route: location.pathname, expires: Date.now() + 60_000,
}));

afterEach(() => {
  publish();
  writeStorage('session', workspaceRetryKey, null);
  setCachedCloudDisklessMode(null);
});

it.each(['second', undefined])('retires a workspace retry on a switch to %s without opening a composer', user => {
  publish('first', 'original');
  save();
  publish(user);
  expect(readStorage('session', workspaceRetryKey)).toBeNull();
});

it('waits for the matching workspace and consumes its retry once', () => {
  setCachedCloudDisklessMode(true);
  save();
  publish('first', 'original');
  expect(takeWorkspaceRetry(() => true)).toBeUndefined();
  publish('first');
  expect(takeWorkspaceRetry(() => true)).toBe('private brief');
  expect(takeWorkspaceRetry(() => true)).toBeUndefined();
});

it('keeps the retry until the editor accepts the text', () => {
  setCachedCloudDisklessMode(true);
  publish('first');
  save();
  expect(takeWorkspaceRetry(() => false)).toBeUndefined();
  expect(readStorage('session', workspaceRetryKey)).toContain('private brief');
  expect(takeWorkspaceRetry(text => text === 'private brief')).toBe('private brief');
  expect(readStorage('session', workspaceRetryKey)).toBeNull();
});
