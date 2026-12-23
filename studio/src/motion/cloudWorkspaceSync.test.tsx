// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WORKSPACE_TRANSITION, workspaceUncertain } from './workspaceTransition';
import { savePersistedStudioDraft, clearPersistedStudioDraft, saveAuthPendingDraft, clearAuthPendingDraft } from './authRecoveryStore';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import {
  markHostedAccountSignedOut, resetAccountSummaryCacheForTest, useAccountSummary,
} from './AccountSettings';
import { getPrivateSwrIdentity, setPrivateSwrIdentity } from './swrCache';

const gateway = vi.hoisted(() => vi.fn());
vi.mock('./gatewayClient', () => ({ gatewayRequest: gateway }));
vi.mock('./useProviderDirectory', () => ({ notifyProvidersChanged: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const personal = { id: 'local-1', externalWorkspaceId: 'personal', workspaceType: 'personal', name: 'Shared name' };
const team = { id: 'local-2', externalWorkspaceId: 'team', workspaceType: 'team', name: 'Shared name' };
const user = { id: 'local-user', appUserId: 'actor' };
const common = { authenticated: true, authMode: 'oidc', authMethod: 'session_cookie', user, workspaces: [team, personal] };
const account = { ...common, activeWorkspace: personal, billing: { plan: 'free' } };
const session = { ...common, authUserId: 'subject', workspaceMemberId: 'member', activeWorkspaceId: personal.id };
const selection = {
  userId: 'subject', appUserId: 'actor', workspaceMemberId: 'member', memberStatus: 'active', role: 'owner', lifecycleState: 'active',
  workspaceId: 'personal', activeWorkspaceId: 'personal', workspaceType: 'personal', activeWorkspaceVersion: 2,
};
const event = { type: 'workspace_changed' };
const requests = vi.fn<typeof fetch>();
const postMessage = vi.fn();
const close = vi.fn();
let channels: Channel[];
class Channel {
  constructor(readonly name: string) { channels.push(this); }
  onmessage?: (event: { data: unknown }) => void;
  postMessage = postMessage;
  close = close;
}
let root: Root;
let state: ReturnType<typeof useAccountSummary>;
function Subscriber() {
  state = useAccountSummary();
  return <textarea defaultValue="unsaved work" />;
}
beforeEach(() => {
  vi.useFakeTimers();
  channels = [];
  vi.stubGlobal('location', new URL('https://studio.example/explore'));
  vi.stubGlobal('BroadcastChannel', Channel);
  vi.stubGlobal('fetch', requests);
  setCachedCloudDisklessMode(true);
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  resetAccountSummaryCacheForTest();
  setPrivateSwrIdentity(null);
  setCachedCloudDisklessMode(null);
  localStorage.removeItem(WORKSPACE_TRANSITION);
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.useRealTimers();
});

async function mount(initial: unknown = account) {
  gateway.mockResolvedValue(initial);
  await act(async () => root.render(<><Subscriber /><Subscriber /></>));
  expect(channels.map(channel => channel.name)).toEqual(['od-auth-session']);
  localStorage.removeItem('om:account-change');
  document.querySelector('textarea')!.value = 'editing';
}

async function send(...messages: unknown[]) {
  await act(async () => {
    for (const data of messages) channels[0].onmessage!({ data });
    await vi.advanceTimersByTimeAsync(60);
  });
}
function respond(...values: unknown[]) {
  for (const value of values) requests.mockResolvedValueOnce(Response.json(value));
}

it('coalesces invalidations and refreshes only the verified session without echoing or entering login', async () => {
  await mount();
  await send('changed', { type: 'signing_out' }, { type: 'signed_out' }, null, { ...event, workspaceId: 'team' });
  expect(requests).not.toHaveBeenCalled();
  respond(session, selection, { ...account, billing: { plan: 'plus' } }, session, selection);
  await send(event, event);
  await send(event);
  expect(requests.mock.calls.map(([url]) => url)).toEqual([
    '/auth/me', '/api/v1/workspaces/current', '/motion-api/account/summary?refresh=true',
    '/auth/me', '/api/v1/workspaces/current',
  ]);
  for (const [, init] of requests.mock.calls) {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', credentials: 'same-origin', redirect: 'error' });
    expect(init?.headers).toBeUndefined();
  }
  expect(state.account?.plan).toBe('plus');
  expect(document.querySelector('textarea')!.value).toBe('editing');
  expect(localStorage.getItem('om:account-change')).toBeNull();
  expect(postMessage).not.toHaveBeenCalled();
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('does not select by name, type or position when Cloud has switched but the open project has not', async () => {
  await mount();
  const scope = getPrivateSwrIdentity();
  respond(session, { ...selection, workspaceId: 'team', activeWorkspaceId: 'team', workspaceType: 'team' });
  await send(event);
  expect(requests).toHaveBeenCalledTimes(2);
  expect(state.account?.activeWorkspace?.id).toBe(personal.id);
  expect(getPrivateSwrIdentity()).toBe(scope);
  await act(async () => { await state.refresh(true); });
  expect(gateway.mock.calls.at(-1)).toEqual(['account/summary?refresh=true']);
  expect(state.account?.activeWorkspace?.id).toBe(personal.id);
  expect(document.querySelector('textarea')!.value).toBe('editing');
});

it.each([
  ['subject mismatch', session, { ...selection, userId: 'other' }],
  ['actor mismatch', session, { ...selection, appUserId: 'other' }],
  ['member mismatch', session, { ...selection, workspaceMemberId: 'other' }],
  ['removed member', session, { ...selection, memberStatus: 'removed' }],
  ['inconsistent selection', session, { ...selection, activeWorkspaceId: 'team' }],
  ['missing mapping', { ...session, workspaces: [team] }, selection],
  ['ambiguous mapping', { ...session, workspaces: [personal, { ...personal, id: 'other' }] }, selection],
  ['wrong type', session, { ...selection, workspaceType: 'team' }],
  ['different Studio scope', { ...session, activeWorkspaceId: team.id }, selection],
] as const)('retains the current editor and billing on %s', async (_, me, current) => {
  await mount();
  respond(me, current);
  await send(event);
  expect(requests).toHaveBeenCalledTimes(2);
  expect(state.account?.plan).toBe('free');
  expect(document.querySelector('textarea')!.value).toBe('editing');
  expect(postMessage).not.toHaveBeenCalled();
});

it('drops older versions and late reads even when transport ignores cancellation', async () => {
  await mount();
  const old = Promise.withResolvers<Response>();
  respond(session, selection);
  requests.mockReturnValueOnce(old.promise);
  await send(event);
  respond(session, { ...selection, activeWorkspaceVersion: 3 }, { ...account, billing: { plan: 'ultra' } });
  await send(event);
  await act(async () => old.resolve(Response.json(account)));
  respond(session, selection);
  await send(event);
  expect(requests).toHaveBeenCalledTimes(8);
  expect(state.account?.plan).toBe('ultra');
});

it('ignores a stale billing result after sign-out and never retries it as a guest', async () => {
  await mount();
  const old = Promise.withResolvers<Response>();
  respond(session, selection);
  requests.mockReturnValueOnce(old.promise);
  await send(event);
  act(() => markHostedAccountSignedOut());
  await act(async () => old.resolve(Response.json(account)));
  await send(event);
  expect(state.account?.state).toBe('signed-out');
  expect(requests).toHaveBeenCalledTimes(3);
});

it('keeps a failed read pending, rejects a different account and cleans up on unmount', async () => {
  await mount();
  requests.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await send(event);
  expect(state.account?.state).toBe('signed-in');
  respond(session, selection, { ...account, user: { ...user, appUserId: 'other' }, billing: { plan: 'plus' } });
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(60);
  });
  expect(requests).toHaveBeenCalledTimes(4);
  expect(state.account?.plan).toBe('free');
  act(() => root.render(null));
  expect(close).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event('focus'));
  await vi.advanceTimersByTimeAsync(60);
  expect(requests).toHaveBeenCalledTimes(4);
});

const selectedTeam = {
  ...selection, workspaceId: 'team', activeWorkspaceId: 'team', workspaceType: 'team', workspaceMemberId: 'member-team',
};
const teamAccount = { ...account, activeWorkspace: team, billing: { plan: 'team' } };
function enableIdleTab() {
  document.querySelectorAll('textarea').forEach(input => { input.value = ''; });
  const request = vi.fn(async (_name, _options, callback) => callback());
  vi.stubGlobal('navigator', { locks: { request } });
  return request;
}

it('adopts a server-confirmed team session and reads billing without overriding the project workspace', async () => {
  await mount();
  const lock = enableIdleTab();
  respond(session, selectedTeam, { ok: true, activeWorkspaceId: team.id }, selectedTeam, teamAccount);
  await send(event);
  expect(lock).toHaveBeenCalledTimes(1);
  expect(requests.mock.calls.map(([url]) => url)).toEqual([
    '/auth/me', '/api/v1/workspaces/current', '/motion-api/account/workspaces/sync',
    '/api/v1/workspaces/current', '/motion-api/account/summary?refresh=true',
  ]);
  const [, post] = requests.mock.calls[2];
  expect(post?.method).toBe('POST');
  expect(JSON.parse(String(post?.body))).toMatchObject({
    previousWorkspaceId: personal.id, workspaceId: 'team', userId: 'subject', appUserId: 'actor',
  });
  expect(requests.mock.calls[4][1]?.headers).toBeUndefined();
  expect(state.account?.activeWorkspace?.id).toBe(team.id);
  expect(state.account?.plan).toBe('team');
  expect(getPrivateSwrIdentity()).toBe('local-user:local-2');
  expect(localStorage.getItem('om:account-change')).toBeNull();
  expect(postMessage).not.toHaveBeenCalled();
});

it.each(['/editor/open', '/agent?chat=active', '/studios/game?game=old', '/?session=active'])(
  'keeps the previous project and job scope on %s', async path => {
    await mount();
    const lock = enableIdleTab();
    vi.stubGlobal('location', new URL(path, 'https://studio.example'));
    respond(session, selectedTeam);
    await send(event);
    expect(lock).not.toHaveBeenCalled();
    expect(requests).toHaveBeenCalledTimes(2);
    expect(state.account?.activeWorkspace?.id).toBe(personal.id);
  },
);

it('never commits a stale switch after the account starts signing out', async () => {
  await mount();
  enableIdleTab();
  const post = Promise.withResolvers<Response>();
  respond(session, selectedTeam);
  requests.mockReturnValueOnce(post.promise);
  await send(event);
  await send({ type: 'signing_out' });
  await act(async () => post.resolve(Response.json({ ok: true, activeWorkspaceId: team.id })));
  expect(requests).toHaveBeenCalledTimes(3);
  expect(state.account?.activeWorkspace?.id).toBe(personal.id);
});

it('refuses a mismatched selection on the confirming read', async () => {
  await mount();
  enableIdleTab();
  respond(session, selectedTeam, { ok: true, activeWorkspaceId: team.id }, selection);
  await send(event);
  expect(requests).toHaveBeenCalledTimes(4);
  expect(state.account?.activeWorkspace?.id).toBe(personal.id);
});

it('serializes a rapid return to the original workspace behind an outstanding session update', async () => {
  await mount();
  const lock = enableIdleTab();
  let tail = Promise.resolve();
  lock.mockImplementation((_name, _options, callback) => {
    tail = tail.then(callback);
    return tail;
  });
  const post = Promise.withResolvers<Response>();
  respond(session, selectedTeam);
  requests.mockReturnValueOnce(post.promise);
  await send(event);
  const returned = { ...selection, activeWorkspaceVersion: 3 };
  respond({ ...session, activeWorkspaceId: team.id, workspaceMemberId: 'member-team' },
    returned, { ok: true, activeWorkspaceId: personal.id }, returned, account);
  await send(event);
  expect(requests).toHaveBeenCalledTimes(3);
  await act(async () => {
    post.resolve(Response.json({ ok: true, activeWorkspaceId: team.id }));
    await tail;
  });
  expect(requests).toHaveBeenCalledTimes(8);
  const writes = requests.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(writes.map(([, init]) => JSON.parse(String(init?.body)).workspaceId)).toEqual(['team', 'personal']);
  expect(state.account?.activeWorkspace?.id).toBe(personal.id);
  expect(postMessage).not.toHaveBeenCalled();
});

it.each(['stored', 'pending'])('pins a %s draft until it is cleared on an idle route', async kind => {
  await mount();
  enableIdleTab();
  if (kind === 'stored') savePersistedStudioDraft('image', { prompt: 'retain me' });
  else saveAuthPendingDraft({ instruction: 'retain me', action: 'generic' });
  respond(session, selectedTeam);
  await send(event);
  expect(requests).toHaveBeenCalledTimes(2);
  expect(state.account?.activeWorkspace?.id).toBe(personal.id);
  respond(session, selectedTeam, { ok: true, activeWorkspaceId: team.id }, selectedTeam, teamAccount);
  await act(async () => {
    if (kind === 'stored') clearPersistedStudioDraft('image');
    else clearAuthPendingDraft();
    await vi.advanceTimersByTimeAsync(60);
  });
  expect(state.account?.activeWorkspace?.id).toBe(team.id);
});

it('finishes an accepted session change when typing starts during the update', async () => {
  await mount();
  enableIdleTab();
  const post = Promise.withResolvers<Response>();
  respond(session, selectedTeam);
  requests.mockReturnValueOnce(post.promise);
  respond(selectedTeam, teamAccount);
  await send(event);
  const input = document.querySelector('textarea')!;
  input.value = 'new text';
  await act(async () => post.resolve(Response.json({ ok: true, activeWorkspaceId: team.id })));
  expect(state.account?.activeWorkspace?.id).toBe(team.id);
  expect(input.value).toBe('new text');
});

it('adopts the verified session from another tab without a second write', async () => {
  await mount();
  enableIdleTab();
  respond({ ...session, activeWorkspaceId: team.id, workspaceMemberId: 'member-team' }, selectedTeam, teamAccount);
  await send(event);
  expect(requests.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  expect(state.account?.activeWorkspace?.id).toBe(team.id);
});

it.each(['confirm', 'summary'])('blocks writes and recovers after a failed %s without focus', async step => {
  await mount();
  enableIdleTab();
  respond(session, selectedTeam, { ok: true, activeWorkspaceId: team.id });
  if (step === 'summary') respond(selectedTeam);
  requests.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await send(event);
  expect(workspaceUncertain()).toBe(true);
  expect(state.account?.activeWorkspace?.id).toBe(personal.id);
  respond({ ...session, activeWorkspaceId: team.id, workspaceMemberId: 'member-team' }, selectedTeam, teamAccount);
  await act(async () => { await vi.advanceTimersByTimeAsync(150); });
  expect(state.account?.activeWorkspace?.id).toBe(team.id);
  expect(workspaceUncertain()).toBe(false);
  expect(requests.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

it('releases the pending draft lock at expiry without manual cleanup', async () => {
  await mount();
  enableIdleTab();
  saveAuthPendingDraft({ instruction: 'pending', action: 'generic' });
  respond(session, selectedTeam);
  await send(event);
  expect(state.account?.activeWorkspace?.id).toBe(personal.id);
  respond(session, selectedTeam, { ok: true, activeWorkspaceId: team.id }, selectedTeam, teamAccount);
  await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60_000 + 100); });
  expect(state.account?.activeWorkspace?.id).toBe(team.id);
});
