// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { safeLocalStorage } from '../utils/safeStorage';
import { designClient } from '../design/designClient';
import { scenarioRequest } from '../scenario/scenarioClient';
import { queueSuperAgentHandoff, consumeSuperAgentHandoff, homeBriefHandoff } from '../motion/superAgentHandoff';
import { syncHostedAccountAfterSignIn } from '../motion/AccountSettings';
import { assetRequest } from '../motion/assetClient';
import { AUTH_RECOVERY_EVENT } from '../motion/authRecoveryStore';
import { gatewayRequest } from '../motion/gatewayClient';
import { motionApi } from '../motion/useWorkspace';
import { enqueueSuperAgentMessage, createSuperAgentChat, startSuperAgentTurn } from './superAgentClient';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';

const denied = { code: 'DRAFT_OWNER_MISMATCH', error: 'Your session has expired. Sign in again to continue.' };
const rejected = () => Response.json(denied, { status: 409 });
const headers = (init?: RequestInit) => {
  const h = new Headers(init?.headers);
  return [h.get('x-studio-draft-user-id'), h.get('x-studio-draft-workspace-id')];
};
let user = 'alice';
const fetcher = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) =>
  String(url).includes('account/summary') ? Response.json({
    authenticated: true, user: { id: user, appUserId: 'external' }, activeWorkspace: { id: 'team' },
  }) : rejected());
beforeEach(async () => {
  user = 'alice';
  setCachedCloudDisklessMode(true);
  vi.stubGlobal('fetch', fetcher);
  expect((await syncHostedAccountAfterSignIn())?.userId).toBe('alice');
  fetcher.mockClear();
});
afterEach(() => { vi.unstubAllGlobals(); setCachedCloudDisklessMode(null); });

const turn = { text: 'private prompt', requestId: 'unique' };
it.each([
  ...['image', 'video', 'audio'].map(modality => [modality, () => assetRequest({ action: 'generate', modality, prompt: turn.text })] as const),
  ['design project', () => designClient.createProject({})],
  ['scenario generation', () => scenarioRequest('generate')],
  ['game trailer', () => motionApi('/games/id/trailer', { method: 'POST' })],
  ['template project', () => gatewayRequest('phase1/call', 'POST', { name: 'openmotion_create_project' })],
  ['retry', () => assetRequest({ action: 'retry_save' })],
  ['resume', () => assetRequest({ action: 'resume' })],
  ['direct generation', () => gatewayRequest('models/generate', 'POST', {})],
  ['asset chat', () => gatewayRequest('assets/conversations/id/turn', 'POST', {})],
  ['queued turn', () => enqueueSuperAgentMessage('chat', turn)],
  ['session creation', () => motionApi('/sessions', { method: 'POST' })],
  ['project creation', () => motionApi('/projects', { method: 'POST' })],
  ['game creation', () => motionApi('/games', { method: 'POST' })],
  ['chat creation', () => createSuperAgentChat({ turn })],
  ['Agent message', () => startSuperAgentTurn('chat', turn)],
] as const)('asserts the document account on %s and requests sign-in without clearing drafts', async (_, submit) => {
  safeLocalStorage()!.setItem('om:swr:v1:private-scope', 'bob:team');
  const recovery = vi.fn();
  window.addEventListener(AUTH_RECOVERY_EVENT, recovery);
  try {
    await expect(submit()).rejects.toMatchObject({ code: denied.code });
    expect(headers(fetcher.mock.calls[0][1])).toEqual(['alice', 'team']);
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).get('x-studio-draft-state')).toBe('owned');
    expect(recovery).toHaveBeenCalledTimes(1);
    expect(recovery.mock.calls[0][0].detail.kind).toBe('auth_required');
  } finally {
    window.removeEventListener(AUTH_RECOVERY_EVENT, recovery);
  }
});

it('keeps the original owner on the older-server first-turn fallback', async () => {
  const created = Promise.withResolvers<Response>();
  fetcher.mockImplementationOnce(() => created.promise);
  const sending = createSuperAgentChat({ turn });
  user = 'bob';
  await syncHostedAccountAfterSignIn();
  created.resolve(Response.json({ conversation: { id: 'chat' } }));
  await expect(sending).rejects.toMatchObject({ name: 'AbortError' });
  expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/turn'))).toBe(false);
});

import { bindDraftAccount } from '../motion/draftSubmission';
import { closeMonetizationGate, getMonetizationGateSnapshot, openBalanceGate } from '../motion/monetization/monetizationGateBus';

it.each([['bob', 'team', 0], ['alice', 'other', 0], ['alice', 'team', 1]] as const)(
  'checks the account at gate opening before retrying as %s in %s', async (userId, workspace, count) => {
    const createTask = vi.fn(), charge = vi.fn();
    openBalanceGate({ onRecovered: () => { createTask(); charge(); } });
    try {
      bindDraftAccount({ state: 'signed-in', userId, activeWorkspace: { id: workspace } } as Parameters<typeof bindDraftAccount>[0]);
      await getMonetizationGateSnapshot()!.onRecovered!();
      expect([createTask.mock.calls.length, charge.mock.calls.length]).toEqual([count, count]);
    } finally { closeMonetizationGate(); }
  });

it('never submits an unverified draft as a legacy client on a cold refresh', async () => {
  bindDraftAccount(null);
  await expect(motionApi('/sessions', { method: 'POST' })).rejects.toMatchObject({ code: denied.code });
  expect(new Headers(fetcher.mock.calls[0][1]?.headers).get('x-studio-draft-state')).toBe('unconfirmed');
});

it('does not auto-send a queued home handoff after the account changes', async () => {
  queueSuperAgentHandoff(homeBriefHandoff('personal', 'request'));
  user = 'bob';
  await syncHostedAccountAfterSignIn();
  expect(consumeSuperAgentHandoff()).toBeNull();
});
