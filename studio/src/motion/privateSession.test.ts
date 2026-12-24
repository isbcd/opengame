// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { apiUrl } from '../../../shared/api-paths';
import { resetPublicBaseCache } from '../../../shared/public-base';
import { safeLocalStorage } from '../utils/safeStorage';
import { studioApiFetch } from '../utils/studioApiFetch';
import { PRIVATE_SCOPE_STORAGE_KEY } from './privateAccountStorage';
import { installPrivateSession, readPrivateView, verifyPrivateSession } from './privateSession';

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

it('binds the first private payload before any summary and rejects a late import', async () => {
  const late = Promise.withResolvers<Response>();
  network.mockResolvedValueOnce(response('one')).mockReturnValueOnce(late.promise).mockResolvedValueOnce(me('two'));
  await studioApiFetch(projects);
  const old = studioApiFetch(projects, { method: 'POST' });
  await studioApiFetch(summary);
  late.resolve(response('one'));
  await expect(old).rejects.toMatchObject({ name: 'AbortError' });
  expect(readPrivateView().revision).toBe(1);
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
  expect(readPrivateView()).toEqual({ owner: 'one', masked: false, revision: 0, guest: false });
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

it.each(['', '?refresh=false', '?refresh=true'])('keeps a summary%s valid across a background check', async query => {
  const late = Promise.withResolvers<Response>();
  const check = Promise.withResolvers<Response>();
  network.mockReturnValueOnce(late.promise).mockReturnValueOnce(check.promise);
  const read = studioApiFetch(summary + query);
  verifyPrivateSession();
  late.resolve(me('one'));
  await expect(read).resolves.toBeInstanceOf(Response);
  expect(readPrivateView().owner).toBe('one');
  check.resolve(me('two'));
  await vi.waitFor(() => expect(readPrivateView().owner).toBe('two'));
});

it('rejects an older identity check after a newer summary confirms another owner', async () => {
  const late = Promise.withResolvers<Response>();
  network.mockReturnValueOnce(late.promise).mockResolvedValueOnce(me('two'));
  verifyPrivateSession();
  await studioApiFetch(summary);
  late.resolve(me('one'));
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(readPrivateView().owner).toBe('two');
  expect(verified).toHaveBeenCalledOnce();
});

it('uses the verified account even when the summary is denied', async () => {
  network.mockResolvedValueOnce(response('one')).mockResolvedValueOnce(response(undefined, {}, 401)).mockResolvedValueOnce(me('two'));
  await studioApiFetch(projects);
  await studioApiFetch(summary);
  await vi.waitFor(() => expect(readPrivateView().revision).toBe(1));
  expect(verified).toHaveBeenCalledWith(expect.objectContaining({ user: { id: 'two' } }), true);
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
  expect(readPrivateView()).toEqual({ owner: 'one', masked: false, revision: 0, guest: false });
  verifyPrivateSession();
  await vi.advanceTimersByTimeAsync(1);
  expect(readPrivateView()).toEqual({ owner: null, masked: false, revision: 1, guest: true });
});

it('allows unlabelled data during deployment without inferring its owner from a marker', async () => {
  safeLocalStorage()!.setItem(PRIVATE_SCOPE_STORAGE_KEY, 'other:workspace');
  network.mockResolvedValueOnce(response()).mockResolvedValueOnce(me('one'));
  await studioApiFetch(projects);
  await studioApiFetch(summary);
  expect(readPrivateView().revision).toBe(0);
});

it.each(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])('checks a conflicting %s without replaying writes', async method => {
  network.mockResolvedValueOnce(me('one')).mockResolvedValueOnce(response('two'))
    .mockResolvedValueOnce(me('one')).mockResolvedValueOnce(response('two'));
  await studioApiFetch(summary);
  await expect(studioApiFetch(projects, { method })).rejects.toMatchObject({ name: 'AbortError' });
  expect(network.mock.calls.filter(([path]) => path === '/auth/me')).toHaveLength(1);
  expect(network.mock.calls.filter(([path]) => path === projects)).toHaveLength(method === 'GET' ? 2 : 1);
  expect(readPrivateView().revision).toBe(0);
});

it('rejects the conflicting response and resets lists only after the new owner is verified', async () => {
  const check = Promise.withResolvers<Response>();
  network.mockResolvedValueOnce(response('one')).mockResolvedValueOnce(response('two')).mockReturnValueOnce(check.promise);
  await studioApiFetch(projects);
  const read = studioApiFetch(projects);
  await vi.waitFor(() => expect(network).toHaveBeenCalledTimes(3));
  expect(readPrivateView().revision).toBe(0);
  check.resolve(me('two'));
  await expect(read).rejects.toMatchObject({ name: 'AbortError' });
  expect(readPrivateView().revision).toBe(1);
  expect(network).toHaveBeenCalledTimes(3);
});

it('keeps an asset list for the account being verified without replaying its POST', async () => {
  const check = Promise.withResolvers<Response>();
  network.mockResolvedValueOnce(me('one')).mockReturnValueOnce(check.promise).mockResolvedValueOnce(response('two'));
  await studioApiFetch(summary);
  verifyPrivateSession();
  const list = studioApiFetch(apiUrl('phase1/call'), { method: 'POST' });
  await new Promise(resolve => setTimeout(resolve, 0));
  check.resolve(me('two'));
  expect((await list).headers.get('X-Studio-Owner')).toBe('two');
  expect(network).toHaveBeenCalledTimes(3);
});

it('rebinds workspace data without resetting an open project for the same user', async () => {
  network.mockResolvedValueOnce(me('one')).mockResolvedValueOnce(response('second-workspace', {
    authenticated: true, user: { id: 'one' }, activeWorkspaceId: 'second',
  }));
  await studioApiFetch(summary);
  await studioApiFetch(summary);
  expect(verified).toHaveBeenLastCalledWith(expect.objectContaining({ activeWorkspaceId: 'second' }), true);
  expect(readPrivateView().revision).toBe(0);
});

it('rechecks the account when a cached page is restored without a focus event', async () => {
  network.mockResolvedValueOnce(me('one')).mockResolvedValueOnce(me('two'));
  await studioApiFetch(summary);
  const show = (persisted: boolean) => document.body.dispatchEvent(new PageTransitionEvent('pageshow', { persisted, bubbles: true }));
  show(false);
  expect(network).toHaveBeenCalledOnce();
  show(true);
  expect(network).toHaveBeenCalledTimes(2);
  await vi.waitFor(() => expect(readPrivateView()).toMatchObject({ owner: 'two', revision: 1 }));
});
