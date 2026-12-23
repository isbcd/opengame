// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPublicBase, renderPublicBaseMeta, resetPublicBaseCache } from '../../../shared/public-base';
import { installMotionLane } from '../utils/motionLaneTestUtils';
import { beginLaneLogout, isOdSilentSignInOptedOut, pendingGameLogout, OD_SILENT_SIGNIN_OPT_OUT_KEY } from './odSilentSignIn';
import { installPublicBaseRouting } from '../utils/publicBase';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { readHostedAccountSummary, resetAccountSummaryCacheForTest, useAccountSummary } from './AccountSettings';
import { getPrivateSwrIdentity, setPrivateSwrIdentity } from './swrCache';
import { STUDIO_DRAFTS_STORAGE_KEY } from './studioDraftSession';
import { useStudioDraftBoundary } from './useStudioDraftBoundary';

const request = vi.hoisted(() => vi.fn());
vi.mock('./gatewayClient', () => ({ gatewayRequest: request }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const summary = (id: string, workspace = id) => ({
  authenticated: true, user: { id, displayName: id }, activeWorkspace: { id: workspace, name: workspace },
  billing: { balanceUsd: id === 'Alice' ? 12 : 73 },
});
const identity = (id: string, workspace = id) => Response.json({ authenticated: true, user: { id }, activeWorkspaceId: workspace });
const logout = () => Response.json({ errorCode: 'auth_required' }, { status: 401 });
const probe = vi.fn();
const changed = vi.fn();
const draft = 'motion.conversation.draft.v1:game';
let model: ReturnType<typeof useAccountSummary>;
let menu: ReturnType<typeof useAccountSummary>;
let root: Root;
let restore: () => void;

function Workspace({ active = true }: { active?: boolean }) {
  menu = useAccountSummary({ eager: false });
  model = useAccountSummary({ eager: false, recheckOnReturn: active });
  const { studioVisit } = useStudioDraftBoundary();
  return <textarea key={studioVisit} />;
}

function wake(event: string) {
  if (event === 'visibilitychange') document.dispatchEvent(new Event(event));
  else if (event === 'pageshow') window.dispatchEvent(Object.assign(new Event(event), { persisted: true }));
  else window.dispatchEvent(new Event(event));
}
async function activate(...events: string[]) {
  await act(async () => {
    events.forEach(wake);
    await vi.advanceTimersByTimeAsync(101);
  });
}
function expectPreserved() {
  expect(model.account?.userId).toBe('Alice');
  expect(getPrivateSwrIdentity()).toBe('Alice:Alice');
  expect(document.querySelector('textarea')?.value).toBe('unsaved source');
  expect(sessionStorage.getItem(STUDIO_DRAFTS_STORAGE_KEY)).toBe('draft');
  expect(localStorage.getItem(draft)).toBe('draft');
  expect(changed).not.toHaveBeenCalled();
}

describe.each(['', '/studio'])('account return at "%s"', base => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', probe);
    if (base) document.head.insertAdjacentHTML('beforeend', renderPublicBaseMeta(createPublicBase({
      origin: location.origin, pagePrefix: base, apiPrefix: '/studio/_api/site',
      authPrefix: '/studio/_api/game', assetPrefix: '/studio-assets/game/abc123',
    })!));
    resetPublicBaseCache();
    restore = installPublicBaseRouting();
    setCachedCloudDisklessMode(true);
    request.mockResolvedValue(summary('Alice'));
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(async () => root.render(<Workspace />));
    await act(async () => { await model.refresh(true); });
    request.mockClear();
    window.addEventListener('motion:account-changed', changed);
    document.querySelector('textarea')!.value = 'unsaved source';
    sessionStorage.setItem(STUDIO_DRAFTS_STORAGE_KEY, 'draft');
    localStorage.setItem(draft, 'draft');
  });
  afterEach(() => {
    window.removeEventListener('motion:account-changed', changed);
    act(() => root.unmount());
    document.body.replaceChildren();
    setPrivateSwrIdentity(null);
    resetAccountSummaryCacheForTest();
    setCachedCloudDisklessMode(null);
    restore();
    document.querySelector('meta[name="od-public-base"]')?.remove();
    resetPublicBaseCache();
    localStorage.removeItem('ogsd.logoutPending.v1');
    localStorage.removeItem(OD_SILENT_SIGNIN_OPT_OUT_KEY);
    vi.unstubAllGlobals();
    vi.resetAllMocks();
    vi.useRealTimers();
  });

  it.each(['focus', 'visibilitychange', 'pageshow'])('checks the identity on %s inside the billing window', async event => {
    probe.mockResolvedValueOnce(identity('Bob'));
    request.mockResolvedValue(summary('Bob'));
    await activate(event);
    expect(probe).toHaveBeenCalledWith(base ? '/studio/_api/game/auth/me' : '/auth/me', expect.objectContaining({ cache: 'no-store' }));
    expect(request).toHaveBeenCalledTimes(1);
    expect(model.account).toMatchObject({ userId: 'Bob', balance: '73', activeWorkspace: { name: 'Bob' } });
    expect(getPrivateSwrIdentity()).toBe('Bob:Bob');
    expect(localStorage.getItem(draft)).toBeNull();
    expect(sessionStorage.getItem(STUDIO_DRAFTS_STORAGE_KEY)).toBeNull();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('runs exactly one more check after a pending read when focus returns again', async () => {
    const first = Promise.withResolvers<Response>();
    probe.mockReturnValueOnce(first.promise).mockResolvedValueOnce(identity('Bob'));
    request.mockResolvedValueOnce(summary('Bob'));
    await activate('focus');
    await activate('focus', 'visibilitychange', 'pageshow');
    await activate('focus');
    expect(probe).toHaveBeenCalledOnce();
    expectPreserved();
    await act(async () => { first.resolve(logout()); });
    expect(probe).toHaveBeenCalledTimes(2);
    expect(getPrivateSwrIdentity()).toBe('Bob:Bob');
    expect(changed).toHaveBeenCalledOnce();
  });

  it.each([false, true])('keeps the next check across navigation with a pending read = %s', async pending => {
    const first = Promise.withResolvers<Response>();
    probe.mockReturnValueOnce(first.promise).mockResolvedValueOnce(identity('Bob'));
    request.mockResolvedValueOnce(summary('Bob'));
    await act(async () => {
      wake('focus');
      if (!pending) first.resolve(identity('Alice'));
      await vi.advanceTimersByTimeAsync(180);
    });
    await act(async () => {
      wake('focus');
      wake('visibilitychange');
      root.render(<Workspace active={false} />);
    });
    expect(probe).toHaveBeenCalledTimes(pending ? 1 : 2);
    if (pending) await act(async () => { first.resolve(logout()); });
    expect(getPrivateSwrIdentity()).toBe('Bob:Bob');
    expect(probe).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenCalledOnce();
  });

  it('resumes a queued check when navigation replaces the workspace', async () => {
    const first = Promise.withResolvers<Response>();
    probe.mockReturnValueOnce(first.promise).mockResolvedValueOnce(identity('Bob'));
    request.mockResolvedValueOnce(summary('Bob'));
    await act(async () => {
      wake('focus');
      wake('focus');
      root.render(<Workspace key="editor" />);
    });
    expect(probe).toHaveBeenCalledTimes(2);
    expect(getPrivateSwrIdentity()).toBe('Bob:Bob');
    await act(async () => { first.resolve(logout()); });
    expect(getPrivateSwrIdentity()).toBe('Bob:Bob');
    expect(changed).toHaveBeenCalledOnce();
  });

  it('immediately rechecks a distinct focus after a failed read', async () => {
    probe.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(identity('Bob'));
    request.mockResolvedValueOnce(summary('Bob'));
    await act(async () => { wake('focus'); });
    expectPreserved();
    await act(async () => { wake('focus'); });
    expect(probe).toHaveBeenCalledTimes(2);
    expect(getPrivateSwrIdentity()).toBe('Bob:Bob');
  });

  it('ignores background events and a normal initial pageshow', async () => {
    window.dispatchEvent(new Event('pageshow'));
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      await activate('focus', 'visibilitychange');
      expect(probe).not.toHaveBeenCalled();
    } finally {
      visibility.mockRestore();
    }
    expectPreserved();
  });

  it('refreshes a new workspace for the same user', async () => {
    probe.mockResolvedValueOnce(identity('Alice', 'team'));
    request.mockResolvedValueOnce(summary('Alice', 'team'));
    await activate('focus');
    expect(getPrivateSwrIdentity()).toBe('Alice:team');
    expect(changed).toHaveBeenCalledOnce();
  });

  it.each(['identity', 'guest'])('retires pending logout on a confirmed %s response before same-user sign-in', async stage => {
    installMotionLane();
    if (stage === 'guest') {
      probe.mockResolvedValueOnce(logout());
      await activate('focus');
    }
    const pending = beginLaneLogout('Alice');
    expect(pending).toBeTruthy();
    probe.mockResolvedValueOnce(stage === 'guest' ? Response.json({ authenticated: false }) : logout());
    await activate('focus');
    expect(pendingGameLogout()).toBeNull();
    expect(isOdSilentSignInOptedOut()).toBe(true);
    expect(changed).toHaveBeenCalledOnce();
    probe.mockResolvedValueOnce(Response.json({ authenticated: true }));
    await activate('focus');
    expect(model.account?.userId).toBe('Alice');
    expect(isOdSilentSignInOptedOut()).toBe(false);
  });

  it('preserves pending logout on ambiguous replies and never settles a newer logout', async () => {
    installMotionLane();
    const first = beginLaneLogout('Alice');
    probe.mockResolvedValueOnce(Response.json({}, { status: 401 }));
    await activate('focus');
    expect(pendingGameLogout()?.raw).toBe(first);
    const slow = Promise.withResolvers<Response>();
    probe.mockReturnValueOnce(slow.promise);
    await activate('focus');
    const next = beginLaneLogout('Alice');
    await act(async () => { slow.resolve(logout()); });
    expect(pendingGameLogout()?.raw).toBe(next);
  });

  it('checks returning guests without querying the account until sign-in', async () => {
    probe.mockResolvedValueOnce(logout()).mockResolvedValueOnce(Response.json({ authenticated: false }))
      .mockResolvedValueOnce(Response.json({ authenticated: true }));
    await activate('focus');
    await activate('pageshow');
    expect(probe).toHaveBeenLastCalledWith(base ? '/studio/_api/game/auth/session' : '/auth/session', expect.anything());
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(summary('Bob'));
    await activate('visibilitychange');
    expect(getPrivateSwrIdentity()).toBe('Bob:Bob');
    expect(request).toHaveBeenCalledOnce();
  });

  it('coalesces a burst, keeps the editor mounted and retries on the next return', async () => {
    const editor = document.querySelector('textarea');
    probe.mockResolvedValueOnce(identity('Alice')).mockResolvedValueOnce(logout());
    await activate('focus', 'visibilitychange', 'pageshow');
    expect(probe).toHaveBeenCalledTimes(1);
    expect(request).not.toHaveBeenCalled();
    expect(document.querySelector('textarea')).toBe(editor);
    expectPreserved();
    await activate('focus');
    expect(model.account?.state).toBe('signed-out');
    expect(getPrivateSwrIdentity()).toBeNull();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('preserves drafts on incomplete reads, timeouts and failures, then retries', async () => {
    probe.mockImplementationOnce(() => new Promise(() => {}))
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ authenticated: true }))
      .mockResolvedValueOnce(identity('Bob')).mockResolvedValueOnce(identity('Bob')).mockResolvedValueOnce(identity('Bob'));
    request.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { status: 401 }))
      .mockResolvedValueOnce(summary('Alice')).mockResolvedValueOnce(summary('Bob'));
    await activate('focus');
    expectPreserved();
    await act(async () => { await vi.advanceTimersByTimeAsync(16000); });
    expectPreserved();
    for (let i = 0; i < 5; i++) {
      await activate('focus');
      expectPreserved();
    }
    await activate('focus');
    expect(model.account?.userId).toBe('Bob');
  });

  it('retires a menu summary started before a newer confirmation of the current owner', async () => {
    const old = Promise.withResolvers<unknown>();
    request.mockReturnValueOnce(old.promise);
    const pending = menu.refresh(true);
    probe.mockResolvedValueOnce(identity('Alice'));
    await activate('focus');
    expectPreserved();
    await act(async () => { old.resolve({ authenticated: false }); await pending; });
    expectPreserved();
  });

  it.each(['identity', 'billing'])('discards superseded %s results before starting the follow-up', async stage => {
    const old = Promise.withResolvers<unknown>();
    if (stage === 'identity') probe.mockReturnValueOnce(old.promise);
    else {
      probe.mockResolvedValueOnce(identity('Bob'));
      request.mockReturnValueOnce(old.promise);
    }
    await activate('visibilitychange');
    expectPreserved();
    probe.mockResolvedValueOnce(identity('Carol'));
    request.mockResolvedValueOnce(summary('Carol'));
    await activate('focus');
    expectPreserved();
    expect(probe).toHaveBeenCalledOnce();
    await act(async () => { old.resolve(stage === 'identity' ? logout() : summary('Bob')); });
    expect(model.account?.userId).toBe('Carol');
    expect(getPrivateSwrIdentity()).toBe('Carol:Carol');
    expect((await readHostedAccountSummary(true, true)).userId).toBe('Carol');
    expect(changed).toHaveBeenCalledTimes(1);
  });
});
