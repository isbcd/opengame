// @vitest-environment happy-dom
import { act, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetPublicBaseCache } from '../../../shared/public-base';
import { setCachedCloudDisklessMode, setCloudAuthHint } from '../utils/cloudRuntime';
import { acceptVerifiedSession, getHostedAccountState, resetAccountSummaryCacheForTest, useAccountSummary } from './AccountSettings';
import { EmbeddedLoginModal } from './EmbeddedLoginModal';
import { installPrivateSession, readPrivateView, verifyPrivateSession } from './privateSession';
import { clearPrivateSwrCache, getPrivateSwrIdentity } from './swrCache';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const account = (id: string) => Response.json({
  authenticated: true, user: { id }, activeWorkspace: { id: 'workspace' },
}, { headers: { 'X-Studio-Owner': id } });
const finish = vi.fn();
let nextSummary: () => Promise<Response>;
let current: string | null;
let dispose: () => void;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(async () => {
  document.head.innerHTML = `<meta name="od-public-base" content="/studio" data-origin="${location.origin}"
    data-api="/studio/site-api" data-assets="/studio/assets" data-auth="/studio/auth-api">`;
  resetPublicBaseCache();
  setCachedCloudDisklessMode(true);
  setCloudAuthHint('guest');
  current = null;
  finish.mockClear();
  nextSummary = async () => account(current!);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const path = new URL(String(input), location.href).pathname;
    if (path === '/auth/me') return current ? account(current) : Response.json({ errorCode: 'auth_required' }, { status: 401 });
    if (path.endsWith('/account/summary')) return nextSummary();
    if (path.endsWith('/begin')) return Response.json({
      providers: ['email'], turnstile: { enabled: false }, attemptId: 'attempt', embeddedEmailEnabled: true,
    });
    if (path.endsWith('/start')) return Response.json({ kind: 'password' });
    if (path.endsWith('/password')) current = 'first';
    if (path.endsWith('/finish')) finish();
    return Response.json({ authenticated: !!current });
  });
  dispose = installPrivateSession(acceptVerifiedSession);
  verifyPrivateSession();
  await vi.waitFor(() => expect(readPrivateView().guest).toBe(true));
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  dispose();
  clearPrivateSwrCache();
  resetAccountSummaryCacheForTest();
  setCachedCloudDisklessMode(null);
  document.head.querySelector('meta[name=od-public-base]')?.remove();
  resetPublicBaseCache();
  vi.unstubAllGlobals();
});

function Login() {
  const [open, setOpen] = useState(true);
  return <EmbeddedLoginModal open={open} mode="guest" hookId="header_signin" onClose={() => setOpen(false)} />;
}

async function submit(field: string, value: string) {
  await act(async () => {
    const input = host.querySelector<HTMLInputElement>(`input[autocomplete="${field}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

async function login() {
  await act(async () => root.render(<Login />));
  await submit('email', 'fixture@example.test');
  await submit('current-password', crypto.randomUUID());
}

it('closes the dialog and finishes once when its summary confirms the guest sign-in', async () => {
  await login();
  expect(getHostedAccountState()).toBe('signed-in');
  expect(getPrivateSwrIdentity()).toBe('first:workspace');
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(host.querySelector('dialog[open]')).toBeNull();
  expect(finish).toHaveBeenCalledTimes(1);
});

it('rejects the delayed login result after another tab confirms a different account', async () => {
  const late = Promise.withResolvers<Response>();
  const summary = vi.fn(async () => account(current!)).mockReturnValueOnce(late.promise);
  nextSummary = summary;
  await login();
  expect(summary).toHaveBeenCalledTimes(1);
  await act(async () => {
    current = 'second';
    verifyPrivateSession(true);
    await vi.waitFor(() => expect(getPrivateSwrIdentity()).toBe('second:workspace'));
    late.resolve(account('first'));
  });
  expect(getPrivateSwrIdentity()).toBe('second:workspace');
  expect(host.querySelector('dialog[open]')).not.toBeNull();
  expect(host.querySelector('[role=alert]')).not.toBeNull();
  expect(finish).not.toHaveBeenCalled();
});

it('does not finish an earlier sign-in if the account changes while decoding the verified summary', async () => {
  const body = Promise.withResolvers<void>();
  const response = account('first');
  const read = response.json.bind(response);
  const decode = vi.spyOn(response, 'json').mockImplementation(async () => {
    await body.promise;
    return read();
  });
  nextSummary = vi.fn(async () => account(current!)).mockResolvedValueOnce(response);
  await login();
  expect(decode).toHaveBeenCalledOnce();
  expect(getPrivateSwrIdentity()).toBe('first:workspace');
  await act(async () => {
    current = 'second';
    verifyPrivateSession(true);
    await vi.waitFor(() => expect(getPrivateSwrIdentity()).toBe('second:workspace'));
    body.resolve();
  });
  expect(getPrivateSwrIdentity()).toBe('second:workspace');
  expect(host.querySelector('[role=alert]')).not.toBeNull();
  expect(finish).not.toHaveBeenCalled();
});

it('returns the verified account to the workspace One Tap refresh caller', async () => {
  let refresh!: ReturnType<typeof useAccountSummary>['refresh'];
  function Caller() {
    const account = useAccountSummary({ eager: false });
    useEffect(() => { refresh = account.refresh; }, [account.refresh]);
    return null;
  }
  await act(async () => root.render(<Caller />));
  current = 'first';
  await act(async () => {
    expect(await refresh(true)).toMatchObject({ userId: 'first', state: 'signed-in' });
  });
});
