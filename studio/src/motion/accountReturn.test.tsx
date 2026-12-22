// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPublicBase, renderPublicBaseMeta, resetPublicBaseCache } from '../../../shared/public-base';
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

function Workspace() {
  menu = useAccountSummary({ eager: false });
  model = useAccountSummary({ eager: false, recheckOnReturn: true });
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
    await vi.advanceTimersByTimeAsync(1100);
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

  it.each(['identity', 'billing'])('discards late %s results even when transport ignores abort', async stage => {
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
    expect(model.account?.userId).toBe('Carol');
    await act(async () => { old.resolve(stage === 'identity' ? logout() : summary('Bob')); });
    expect(model.account?.userId).toBe('Carol');
    expect(getPrivateSwrIdentity()).toBe('Carol:Carol');
    expect((await readHostedAccountSummary(true, true)).userId).toBe('Carol');
    expect(changed).toHaveBeenCalledTimes(1);
  });
});
