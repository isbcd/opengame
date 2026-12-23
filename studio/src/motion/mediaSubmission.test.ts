// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { createChatOwners } from '../../../shared/chat-submission';
import { AcceptedChatOutsideScope } from '../utils/chatResponseScope';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { assetRequest } from './assetClient';
import { chatHydration, hydrationCases } from './chatHydrationTestHarness';
import { captureChatSubmission } from './chatOwner';
import { gatewayRequest } from './gatewayClient';
import { clearPrivateSwrCache, setPrivateSwrIdentity } from './swrCache';

afterEach(() => {
  vi.unstubAllGlobals();
  setCachedCloudDisklessMode(null);
});

for (const action of ['generate', 'resume', 'retry_save', 'model']) {
  it.each(hydrationCases)(action + ' keeps the click through $stage hydration ($change)', async test => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    setCachedCloudDisklessMode(true);
    const page = chatHydration(test);
    const accepted = vi.fn(() => Response.json({ job: { id: 'one' } }));
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.includes('/account/summary')) return page.read();
      if (action !== 'model') expect(JSON.parse(String(init.body)).arguments.action).toBe(action);
      return page.post(init, accepted);
    });
    const submission = captureChatSubmission()!;
    const request = action === 'model'
      ? gatewayRequest('models/generate', 'POST', {}, { submission })
      : assetRequest({ action }, submission);
    const result = request.catch(error => error);
    await page.finish();
    expect(accepted).toHaveBeenCalledTimes(page.rejected ? 0 : 1);
    if (page.rejected) expect(await result).toMatchObject({ status: 409, current: { label: 'Second' } });
    else if (test.change === 'same') expect(await result).toEqual({ job: { id: 'one' } });
    else expect(await result).toBeInstanceOf(AcceptedChatOutsideScope);
  });
}

it.each(['user', 'workspace', 'logout'])('keeps a late success out after leaving and returning via %s', async change => {
  const original = { userId: 'a', workspaceId: 'one' };
  setPrivateSwrIdentity(original);
  const owners = createChatOwners();
  owners.update('a', 'one');
  vi.stubGlobal('fetch', async () => {
    if (change === 'logout') clearPrivateSwrCache();
    else setPrivateSwrIdentity(change === 'user' ? { ...original, userId: 'b' } : { ...original, workspaceId: 'two' });
    setPrivateSwrIdentity(original);
    return Response.json({ job: {} });
  });
  try {
    await expect(gatewayRequest('models/generate', 'POST', {}, { submission: owners.capture() })).rejects.toBeInstanceOf(AcceptedChatOutsideScope);
  } finally { setPrivateSwrIdentity(null); }
});

it('fails closed without a click owner, never treats a busy response as a new owner and leaves reads unbound', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ code: 'BUSY', current: { user: 'other' } }, { status: 409 }));
  vi.stubGlobal('fetch', fetch);
  const owners = createChatOwners(async () => undefined);
  await expect(assetRequest({ action: 'generate' }, owners.capture())).rejects.toThrow('Could not update account');
  expect(fetch).not.toHaveBeenCalled();
  owners.update('a');
  const submission = owners.capture();
  const error = await gatewayRequest('phase1/call', 'POST', {}, { submission }).catch(reason => reason);
  expect(error.current).toBeUndefined();
  expect(new Headers(fetch.mock.calls[0][1].headers).get('x-studio-draft-state')).toBe('user-only');
  await expect(assetRequest({ action: 'list' })).rejects.toMatchObject({ status: 409, code: 'BUSY' });
  expect(new Headers(fetch.mock.calls[1][1].headers).has('x-studio-draft-state')).toBe(false);
});

it.each([409, 500])('keeps a stale %i failure distinct from an accepted submission', async status => {
  setPrivateSwrIdentity({ userId: 'a', workspaceId: 'one' });
  const owners = createChatOwners();
  owners.update('a', 'one');
  vi.stubGlobal('fetch', async () => {
    setPrivateSwrIdentity({ userId: 'b', workspaceId: 'one' });
    return Response.json({ code: 'BUSY', current: { user: 'b' } }, { status });
  });
  try {
    const error = await assetRequest({ action: 'resume' }, owners.capture()).catch(reason => reason);
    expect(error).toMatchObject({ status, code: 'BUSY' });
    expect(error.current).toBeUndefined();
    expect(error).not.toBeInstanceOf(AcceptedChatOutsideScope);
  } finally { setPrivateSwrIdentity(null); }
});
