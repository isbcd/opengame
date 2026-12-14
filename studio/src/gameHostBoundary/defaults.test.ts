// @vitest-environment happy-dom
import { expect, test, vi } from 'vitest';
import { subscribeAccountChanged } from './account';
import { gameFetch } from './api';
import { getGameRoot } from './chrome';
import { flushStorage, hydrateStorage, notifyStorage, readStorage, storageKeys, subscribeStorage, writeStorage } from './storage';

test('standalone storage preserves areas, synchronous updates and synthetic notifications', async () => {
  const key = 'game-test:preference';
  const listener = vi.fn();
  const off = subscribeStorage('local', listener);
  try {
    writeStorage('session', key, 'temporary');
    writeStorage('local', key, 'saved');
    await flushStorage();
    await hydrateStorage('local', [key]);
    expect(localStorage.getItem(key)).toBe('saved');
    expect(readStorage('session', key)).toBe('temporary');
    expect(storageKeys('local', 'game-test:')).toEqual([key]);
    notifyStorage('session', key);
    expect(listener).not.toHaveBeenCalled();
    window.dispatchEvent(new StorageEvent('storage', { key }));
    notifyStorage('local', key);
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    notifyStorage('local', key);
    expect(listener).toHaveBeenCalledTimes(2);
  } finally {
    off();
    writeStorage('session', key, null);
    writeStorage('local', key, null);
  }
  expect(readStorage('local', key)).toBeNull();
});

test('standalone account changes and DOM queries use the original window', () => {
  expect(getGameRoot()).toBe(document);
  const listener = vi.fn();
  const off = subscribeAccountChanged(listener);
  window.dispatchEvent(new Event('motion:account-changed'));
  off();
  window.dispatchEvent(new Event('motion:account-changed'));
  expect(listener).toHaveBeenCalledOnce();
});

test('standalone requests use the browser fetch implementation', async () => {
  const response = await gameFetch('data:text/plain,game');
  expect(await response.text()).toBe('game');
});
