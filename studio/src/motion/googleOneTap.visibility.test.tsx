// @vitest-environment jsdom
import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  MotionGoogleOneTap, ONETAP_SYNC_STORAGE_KEY, resetOneTapStateForTests, retryMotionOneTap,
  suppressOneTapAfterConfirmedLogout, type GoogleAccountsIdInitializeConfig,
} from './googleOneTap';

vi.mock('./tracking', () => ({ trackMotion: vi.fn(async () => 'queued') }));
vi.mock('./amrSessionSync', () => ({ startAmrSessionSync: vi.fn() }));

const roots: Root[] = [];
const callbacks: GoogleAccountsIdInitializeConfig['callback'][] = [];
let visibility: DocumentVisibilityState;
let session: () => Promise<Response>;
const exchanges = vi.fn();
const success = vi.fn();
const onError = vi.fn();
const prompt = vi.fn();

function mount(explicit = false) {
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  roots.push(root);
  const props = {
    account: { state: 'signed-out', consoleUrl: '/', authMode: 'oidc' } as const,
    accountError: false, bfBannerVisible: false, refreshAccount: async () => {},
    onSuccess: success, onError, delayMs: 0, explicitButton: explicit ? document.createElement('div') : null,
  };
  act(() => root.render(<MotionGoogleOneTap {...props} />));
  return () => act(() => root.render(<MotionGoogleOneTap {...props} account={{ ...props.account, state: 'signed-in' }} />));
}

function simulateBrowserEvent(target: Window | Document, event: Event) {
  target.dispatchEvent(event);
}

async function changeVisibility(next: DocumentVisibilityState) {
  await act(async () => {
    visibility = next;
    simulateBrowserEvent(document, new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function receive(index = 0) {
  await act(async () => {
    callbacks[index]({ credential: 'local-fixture' });
    await vi.advanceTimersByTimeAsync(0);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  window.google = { accounts: { id: {
    initialize: config => { callbacks.push(config.callback); },
    // FedCM may omit display notifications entirely.
    prompt, renderButton: vi.fn(),
  } } };
  session = async () => Response.json({ authenticated: false });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/auth/one-tap/challenge') return Response.json({
      challengeId: 'challenge-' + callbacks.length, nonce: 'fixture', clientId: 'fixture',
      expiresAt: new Date(Date.now() + 10_000).toISOString(),
    });
    if (url === '/auth/session') return session();
    if (url === '/auth/one-tap') {
      exchanges(JSON.parse(String(init?.body)).challengeId);
      return Response.json({ authenticated: true, planTier: 'pro' });
    }
    throw new Error('Unexpected request');
  }));
});

afterEach(() => {
  act(() => { for (const root of roots.splice(0)) root.unmount(); });
  callbacks.length = 0;
  resetOneTapStateForTests();
  delete window.google;
  document.body.replaceChildren();
  safeLocalStorage()?.clear();
  safeSessionStorage()?.clear();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(['before', 'after', 'explicit'])('uses the original challenge when the response arrives %s return', async mode => {
  mount(mode === 'explicit');
  await vi.advanceTimersByTimeAsync(0);
  await changeVisibility('hidden');
  if (mode !== 'after') await receive();
  expect(exchanges).not.toHaveBeenCalled();
  await changeVisibility('visible');
  if (mode === 'after') await receive();
  expect(callbacks).toHaveLength(1);
  expect(prompt).toHaveBeenCalledTimes(mode === 'explicit' ? 0 : 1);
  expect(exchanges).toHaveBeenCalledExactlyOnceWith('challenge-0');
  expect(success).toHaveBeenCalledOnce();
});

it.each(['logout', 'sibling logout', 'pagehide', 'account switch', 'existing session', 'unknown session',
  'expired', 'retry', 'unmount'])('rejects a suspended response after %s', async reason => {
  const switchAccount = mount();
  await vi.advanceTimersByTimeAsync(0);
  await changeVisibility('hidden');
  await receive();
  switch (reason) {
    case 'logout': suppressOneTapAfterConfirmedLogout(); break;
    case 'sibling logout': simulateBrowserEvent(window, new StorageEvent('storage', { key: ONETAP_SYNC_STORAGE_KEY, newValue: '1' })); break;
    case 'pagehide': simulateBrowserEvent(window, new Event('pagehide')); break;
    case 'account switch': switchAccount(); break;
    case 'existing session': session = async () => Response.json({ authenticated: true }); break;
    case 'unknown session': session = async () => Response.json({}); break;
    case 'expired': await vi.advanceTimersByTimeAsync(10_000); break;
    case 'retry': act(() => retryMotionOneTap()); break;
    case 'unmount': act(() => roots.pop()!.unmount()); break;
  }
  await changeVisibility('visible');
  await receive();
  expect(exchanges).not.toHaveBeenCalled();
  expect(success).not.toHaveBeenCalled();
  expect(onError).not.toHaveBeenCalled();
  if (reason === 'logout') expect(prompt).toHaveBeenCalledOnce();
});

it('checks the deadline again when the session read finishes', async () => {
  mount();
  await vi.advanceTimersByTimeAsync(0);
  await changeVisibility('hidden');
  session = async () => {
    await new Promise(resolve => setTimeout(resolve, 10_000));
    return Response.json({ authenticated: false });
  };
  await changeVisibility('visible');
  await receive();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(exchanges).not.toHaveBeenCalled();
});

it('does not reuse a challenge while the first response is waiting or after it succeeds', async () => {
  mount();
  await vi.advanceTimersByTimeAsync(0);
  await changeVisibility('hidden');
  await receive();
  await receive();
  await changeVisibility('visible');
  await receive();
  expect(exchanges).toHaveBeenCalledOnce();
  expect(success).toHaveBeenCalledOnce();
});

it('ignores an older picker after a second instance succeeds', async () => {
  mount();
  await vi.advanceTimersByTimeAsync(0);
  await changeVisibility('hidden');
  await changeVisibility('visible');
  mount();
  await vi.advanceTimersByTimeAsync(0);
  await receive(1);
  await receive(0);
  expect(exchanges).toHaveBeenCalledExactlyOnceWith('challenge-1');
  expect(success).toHaveBeenCalledOnce();
});

it.each(['expired', 'failed probe', 'unknown session', 'pagehide', 'logout'])(
  'hands the explicit button back to the modal only for a live failed resume after %s', async reason => {
    mount(true);
    await vi.advanceTimersByTimeAsync(0);
    await changeVisibility('hidden');
    switch (reason) {
      case 'expired': await vi.advanceTimersByTimeAsync(10_000); break;
      case 'failed probe': session = async () => { throw new Error('Offline'); }; break;
      case 'unknown session': session = async () => Response.json({}); break;
      case 'pagehide': simulateBrowserEvent(window, new Event('pagehide')); break;
      case 'logout': suppressOneTapAfterConfirmedLogout(); break;
    }
    await changeVisibility('visible');
    await receive();
    await receive();
    expect(onError).toHaveBeenCalledTimes(reason === 'pagehide' || reason === 'logout' ? 0 : 1);
    expect(callbacks).toHaveLength(1);
    expect(exchanges).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  },
);
