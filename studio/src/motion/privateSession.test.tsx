// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiUrl } from '../../../shared/api-paths';
import { resetPublicBaseCache } from '../../../shared/public-base';
import { safeLocalStorage } from '../utils/safeStorage';
import { studioApiFetch } from '../utils/studioApiFetch';
import { withPrivateView } from '../hooks/withPrivateView';
import { PRIVATE_SCOPE_STORAGE_KEY } from './privateAccountStorage';
import { capturePrivateView, installPrivateSession, readPrivateView, verifyPrivateSession } from './privateSession';
import { getPrivateAccountLeaveEpoch, getPrivateSwrIdentity, setPrivateSwrIdentity, subscribeRemoteAccountChange } from './swrCache';

const projects = apiUrl('design/projects');
const summary = apiUrl('account/summary');
const response = (owner?: string, body: object = {}, status = 200) =>
  Response.json(body, { status, headers: owner ? { 'X-Studio-Owner': owner } : {} });
const me = (owner: string) => response(owner, { authenticated: true, user: { id: owner }, activeWorkspaceId: 'workspace' });
const network = vi.fn<typeof fetch>();
const verified = vi.fn();
let dispose: () => void;

beforeEach(() => {
  document.head.innerHTML = `<meta name="od-public-base" content="/studio" data-origin="${location.origin}"
    data-auth="/studio/auth-api" data-api="/studio/site-api" data-assets="/studio/assets">`;
  resetPublicBaseCache();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', network.mockReset());
  verified.mockClear();
  dispose = installPrivateSession(verified);
});

afterEach(() => {
  dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  safeLocalStorage()!.clear();
});

it('binds the first private payload before any summary and retires late imports and reads', async () => {
  const late = Promise.withResolvers<Response>();
  network.mockResolvedValueOnce(response('one')).mockReturnValueOnce(late.promise).mockResolvedValueOnce(me('two'));
  await studioApiFetch(projects);
  const navigate = capturePrivateView();
  const old = studioApiFetch(projects, { method: 'POST' });
  await studioApiFetch(summary);
  late.resolve(response('one'));
  await expect(old).rejects.toMatchObject({ name: 'AbortError' });
  expect(navigate()).toBe(false);
  expect(readPrivateView().revision).toBe(1);
});

it.each(['GET', 'POST'])('never delivers a first %s from before an inconclusive session check', async method => {
  const first = Promise.withResolvers<Response>();
  network.mockReturnValueOnce(first.promise).mockResolvedValueOnce(response(undefined, {}, 503))
    .mockResolvedValueOnce(response('two'));
  const read = studioApiFetch(projects, { method });
  verifyPrivateSession();
  first.resolve(response('one'));
  if (method === 'GET') {
    expect((await read).headers.get('X-Studio-Owner')).toBe('two');
    expect(network).toHaveBeenCalledTimes(3);
  } else {
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
    expect(network).toHaveBeenCalledTimes(2);
  }
  expect(readPrivateView().masked).toBe(false);
});

it.each(['one', 'two'])('waits for a return check and reuses only a matching first read (%s)', async owner => {
  const first = Promise.withResolvers<Response>();
  const check = Promise.withResolvers<Response>();
  network.mockReturnValueOnce(first.promise).mockReturnValueOnce(check.promise).mockResolvedValueOnce(response(owner));
  const read = studioApiFetch(projects);
  verifyPrivateSession();
  first.resolve(response('one'));
  await Promise.resolve();
  check.resolve(me(owner));
  expect((await read).headers.get('X-Studio-Owner')).toBe(owner);
  expect(network).toHaveBeenCalledTimes(owner === 'one' ? 2 : 3);
});

it.each(['one', 'two'])('holds a known owner’s late read across a covered recheck (%s)', async owner => {
  const late = Promise.withResolvers<Response>();
  const check = Promise.withResolvers<Response>();
  network.mockResolvedValueOnce(response('one')).mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce(response(undefined, {}, 503)).mockReturnValueOnce(check.promise);
  await studioApiFetch(projects);
  const delivered = vi.fn();
  const read = studioApiFetch(projects).then(delivered, delivered);
  verifyPrivateSession(true);
  late.resolve(response('one'));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(delivered).not.toHaveBeenCalled();
  verifyPrivateSession();
  check.resolve(me(owner));
  await read;
  expect(delivered).toHaveBeenCalledWith(owner === 'one' ? expect.any(Response) : expect.objectContaining({ name: 'AbortError' }));
});

it('does not let an older initial response reverse the first owner', async () => {
  const late = Promise.withResolvers<Response>();
  network.mockReturnValueOnce(late.promise).mockResolvedValueOnce(response('new')).mockResolvedValueOnce(response('new'));
  const old = studioApiFetch(projects);
  await studioApiFetch(projects);
  late.resolve(response('old'));
  expect((await old).headers.get('X-Studio-Owner')).toBe('new');
  expect(readPrivateView().revision).toBe(0);
});

it('retires the old view on a new private header without waiting for either account endpoint', async () => {
  network.mockResolvedValueOnce(response('one')).mockResolvedValueOnce(response('two')).mockResolvedValueOnce(response(undefined, {}, 503));
  await studioApiFetch(projects);
  await expect(studioApiFetch(apiUrl('super-agent/chats'))).rejects.toMatchObject({ name: 'AbortError' });
  expect(readPrivateView().revision).toBe(1);
  expect(verified).toHaveBeenCalledWith({ changed: true, account: undefined });
});

it('keeps checking a covered view every fifteen seconds and stops when the same owner returns', async () => {
  vi.useFakeTimers();
  network.mockResolvedValueOnce(response('one')).mockImplementation(async () => response(undefined, {}, 503));
  await studioApiFetch(projects);
  verifyPrivateSession(true);
  await vi.advanceTimersByTimeAsync(39200);
  expect(network).toHaveBeenCalledTimes(7);
  expect(readPrivateView()).toMatchObject({ masked: true, revision: 0 });
  network.mockResolvedValueOnce(me('one'));
  await vi.advanceTimersByTimeAsync(15000);
  expect(readPrivateView()).toEqual({ masked: false, revision: 0, guest: false });
  await vi.advanceTimersByTimeAsync(60000);
  expect(network).toHaveBeenCalledTimes(8);
});

it('pauses covered retries in the background and checks immediately on return', async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const page: EventTarget = document;
  try {
    network.mockImplementation(async () => response(undefined, {}, 503));
    verifyPrivateSession(true);
    await vi.advanceTimersByTimeAsync(1);
    hidden.mockReturnValue(true);
    page.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60000);
    expect(network).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false);
    network.mockResolvedValueOnce(me('one'));
    page.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1);
    expect(network).toHaveBeenCalledTimes(2);
    expect(readPrivateView().masked).toBe(false);
  } finally {
    hidden.mockRestore();
  }
});

it('uses the verified account even when the summary is denied', async () => {
  network.mockResolvedValueOnce(response('one')).mockResolvedValueOnce(response(undefined, {}, 401)).mockResolvedValueOnce(me('two'));
  await studioApiFetch(projects);
  await studioApiFetch(summary);
  await vi.waitFor(() => expect(readPrivateView().revision).toBe(1));
  expect(verified).toHaveBeenCalledWith(expect.objectContaining({ changed: true, account: expect.objectContaining({ user: { id: 'two' } }) }));
});

it('keeps the same draft node when a peer clears storage before the first summary', async () => {
  const editor = document.createElement('div');
  const root = createRoot(editor);
  const Draft = withPrivateView(() => <textarea />);
  const leave = getPrivateAccountLeaveEpoch();
  const unsubscribe = subscribeRemoteAccountChange(() => verifyPrivateSession());
  try {
    network.mockResolvedValueOnce(response('one')).mockResolvedValueOnce(me('one'));
    await studioApiFetch(projects);
    act(() => root.render(<Draft />));
    const input = editor.querySelector('textarea')!;
    input.value = 'unsaved';
    await act(async () => {
      const sibling: EventTarget = window;
      sibling.dispatchEvent(new StorageEvent('storage', { key: PRIVATE_SCOPE_STORAGE_KEY, oldValue: 'one:workspace' }));
      await vi.waitFor(() => expect(verified).toHaveBeenCalled());
    });
    expect(getPrivateAccountLeaveEpoch()).toBe(leave);
    expect(editor.querySelector('textarea')).toBe(input);
    expect(input.value).toBe('unsaved');
  } finally {
    unsubscribe();
    act(() => root.unmount());
  }
});

it('requires the business error code on the identity endpoint and ignores a superseded logout', async () => {
  vi.useFakeTimers();
  const stale = Promise.withResolvers<Response>();
  const guest = () => response(undefined, { errorCode: 'auth_required' }, 401);
  network.mockResolvedValueOnce(response('one')).mockResolvedValueOnce(response(undefined, {}, 401))
    .mockReturnValueOnce(stale.promise).mockResolvedValueOnce(me('one')).mockResolvedValueOnce(guest());
  await studioApiFetch(projects);
  verifyPrivateSession(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(readPrivateView().masked).toBe(true);
  verifyPrivateSession(true);
  verifyPrivateSession();
  stale.resolve(guest());
  await vi.advanceTimersByTimeAsync(1);
  expect(readPrivateView()).toEqual({ masked: false, revision: 0, guest: false });
  verifyPrivateSession();
  await vi.advanceTimersByTimeAsync(1);
  expect(readPrivateView()).toEqual({ masked: false, revision: 1, guest: true });
});

it('allows unlabelled data during deployment without inferring its owner from a marker', async () => {
  safeLocalStorage()!.setItem(PRIVATE_SCOPE_STORAGE_KEY, 'other:workspace');
  network.mockResolvedValueOnce(response()).mockResolvedValueOnce(me('one'));
  await studioApiFetch(projects);
  const current = capturePrivateView();
  await studioApiFetch(summary);
  expect(current()).toBe(true);
});

it('never trusts persisted ownership before verification or deletes a matching tab’s new draft on binding', () => {
  const storage = safeLocalStorage()!;
  storage.setItem(PRIVATE_SCOPE_STORAGE_KEY, 'one:workspace');
  const key = 'motion.conversation.draft.v1:example';
  storage.setItem(key, 'unsaved');
  expect(getPrivateSwrIdentity()).toBeNull();
  setPrivateSwrIdentity({ userId: 'one', workspaceId: 'workspace' });
  expect(storage.getItem(key)).toBe('unsaved');
  expect(getPrivateSwrIdentity()).toBe('one:workspace');
  setPrivateSwrIdentity(null);
});
