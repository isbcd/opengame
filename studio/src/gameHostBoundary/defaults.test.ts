// @vitest-environment happy-dom
import { expect, test, vi } from 'vitest';
import { accountGatewayRequest, reportAuthFailure, subscribeAccountChanged } from './account';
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

test('standalone account requests forward their arguments and dispatch classified failures only', async () => {
  const gatewayRequest = vi.fn().mockResolvedValue({ ok: true });
  vi.doMock('../motion/gatewayClient', () => ({ gatewayRequest }));
  const listener = vi.fn();
  window.addEventListener('motion:auth-recovery', listener);
  try {
    expect(await accountGatewayRequest('/account', 'POST', { example: 1 })).toEqual({ ok: true });
    expect(gatewayRequest).toHaveBeenCalledWith('/account', 'POST', { example: 1 });
    expect(await reportAuthFailure({ status: 500 })).toBe(false);
    expect(await reportAuthFailure({ status: 503, code: 'AUTH_UNAVAILABLE' })).toBe(true);
    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.calls[0][0].detail.kind).toBe('auth_unavailable');
  } finally {
    window.removeEventListener('motion:auth-recovery', listener);
    vi.doUnmock('../motion/gatewayClient');
  }
});

test('standalone subscriptions and notifications work without a window', () => {
  vi.stubGlobal('window', undefined);
  try {
    subscribeAccountChanged(vi.fn())();
    subscribeStorage('local', vi.fn())();
    notifyStorage('local', 'key');
  } finally {
    vi.unstubAllGlobals();
  }
});

test('denied storage suppresses area checks but preserves synthetic events and read errors', () => {
  const listener = vi.fn();
  const off = subscribeStorage('local', listener);
  const area = localStorage;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!;
  const denied = new DOMException('Denied', 'SecurityError');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw denied; } });
  try {
    window.dispatchEvent(new StorageEvent('storage', { key: 'key', storageArea: area }));
    notifyStorage('local', 'key');
    expect(listener).not.toHaveBeenCalled();
    window.dispatchEvent(new StorageEvent('storage', { key: 'key' }));
    expect(listener).toHaveBeenCalledOnce();
    expect(() => readStorage('local', 'key')).toThrow(denied);
  } finally {
    Object.defineProperty(globalThis, 'localStorage', descriptor);
    off();
  }
});
