// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { notifyWorkspaceRevoked } from '../utils/trackingContextFetch';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { expireTeamSummaryOnReturn, resetAccountSummaryCacheForTest, useAccountSummary } from './AccountSettings';
import { clearAuthPendingDraft, readAuthPendingDraft, saveAuthPendingDraft } from './authRecoveryStore';
import { setPrivateSwrIdentity } from './swrCache';

const hooks = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('./gatewayClient', () => ({ gatewayRequest: hooks.request }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;

it.each(['denial', 'return'])('recovers a removed team on %s before notifying consumers and preserves pending input', async trigger => {
  hooks.request.mockReset();
  setCachedCloudDisklessMode(true);
  resetAccountSummaryCacheForTest();
  setPrivateSwrIdentity(null);
  const originalUrl = location.href;
  const team = { id: 'team', workspaceType: 'team' };
  const personal = { id: 'personal', workspaceType: 'personal' };
  const account = { authenticated: true, user: { id: 'member' }, activeWorkspace: team, workspaces: [team, personal] };
  hooks.request.mockResolvedValue(account);
  const models: Array<ReturnType<typeof useAccountSummary>> = [];
  const Consumer = ({ index }: { index: number }) => {
    models[index] = useAccountSummary();
    return null;
  };
  root = createRoot(document.createElement('div'));
  const changed: string[] = [];
  const dispatch = window.dispatchEvent.bind(window);
  const spy = vi.spyOn(window, 'dispatchEvent').mockImplementation(event => {
    if (event.type === 'motion:account-changed') changed.push(location.pathname);
    return dispatch(event);
  });
  try {
    await act(async () => root!.render(<><Consumer index={0} /><Consumer index={1} /></>));
    history.replaceState(null, '', '/agent/old-team-chat');
    changed.length = 0; // Ignore initial sign-in hydration.
    saveAuthPendingDraft({ action: 'save_edit', instruction: 'unfinished', autoResume: true });
    expect(readAuthPendingDraft()?.autoResume).toBe(true);
    let resolveOld!: (value: typeof account) => void;
    hooks.request.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
    let oldRead!: Promise<unknown>;
    await act(async () => { oldRead = models[0].refresh(true); });
    hooks.request.mockResolvedValue({ ...account, activeWorkspace: personal, workspaces: [personal] });
    if (trigger === 'denial') {
      await act(async () => {
        notifyWorkspaceRevoked();
        notifyWorkspaceRevoked();
      });
      await act(async () => { resolveOld(account); await oldRead; });
    } else {
      await act(async () => { resolveOld(account); await oldRead; });
      await act(async () => {
        expireTeamSummaryOnReturn();
        const focus = models[0].refresh(true, true);
        expireTeamSummaryOnReturn();
        await Promise.all([focus, models[1].refresh(true, true)]);
      });
    }
    expect(hooks.request.mock.calls.map(([route]) => route)).toEqual([
      'account/summary', 'account/summary?refresh=true',
      trigger === 'denial' ? 'account/summary' : 'account/summary?refresh=true',
    ]);
    expect(changed).toEqual(['/agent']);
    for (const model of models) expect(model.account).toMatchObject({ state: 'signed-in', activeWorkspace: personal, workspaces: [personal] });
    expect(readAuthPendingDraft()?.instruction).toBe('unfinished');
    expect(readAuthPendingDraft()?.autoResume).toBeFalsy();
  } finally {
    spy.mockRestore();
    history.replaceState(null, '', originalUrl);
    clearAuthPendingDraft();
    act(() => root!.unmount());
    root = undefined;
    resetAccountSummaryCacheForTest();
    setPrivateSwrIdentity(null);
    setCachedCloudDisklessMode(null);
  }
});
