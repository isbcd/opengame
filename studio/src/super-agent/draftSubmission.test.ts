// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { safeLocalStorage } from '../utils/safeStorage';
import { designClient } from '../design/designClient';
import { scenarioRequest } from '../scenario/scenarioClient';
import { bindDraftAccount, draftHeaders } from '../motion/draftSubmission';
import { syncHostedAccountAfterSignIn } from '../motion/AccountSettings';
import { assetRequest } from '../motion/assetClient';
import { AUTH_RECOVERY_EVENT } from '../motion/authRecoveryStore';
import { gatewayRequest } from '../motion/gatewayClient';
import { motionApi } from '../motion/useWorkspace';
import { enqueueSuperAgentMessage, createSuperAgentChat, startSuperAgentTurn } from './superAgentClient';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';

const denied = { code: 'DRAFT_OWNER_MISMATCH', error: 'The account changed. Switch back before trying again.' };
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
afterEach(() => { bindDraftAccount(null); vi.unstubAllGlobals(); setCachedCloudDisklessMode(null); });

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
  ['remix', () => motionApi('/games/id/remix', { method: 'POST' })],
  ['game creation', () => motionApi('/games', { method: 'POST' })],
  ['chat creation', () => createSuperAgentChat({ turn })],
  ['Agent message', () => startSuperAgentTurn('chat', turn)],
] as const)('asserts the document account on %s without starting sign-in recovery', async (_, submit) => {
  safeLocalStorage()!.setItem('om:swr:v1:private-scope', 'bob:team');
  const recovery = vi.fn();
  window.addEventListener(AUTH_RECOVERY_EVENT, recovery);
  try {
    await expect(submit()).rejects.toMatchObject({ code: denied.code });
    expect(headers(fetcher.mock.calls[0][1])).toEqual(['alice', 'team']);
    expect(recovery).not.toHaveBeenCalled();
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


it('keeps the first owner across unavailable reads and uses a refreshed workspace for the next click', () => {
  const original = draftHeaders();
  bindDraftAccount({ state: 'unavailable', consoleUrl: '' });
  expect(draftHeaders()).toEqual(original);
  bindDraftAccount({ state: 'signed-in', userId: user, activeWorkspace: { id: 'other' } } as Parameters<typeof bindDraftAccount>[0]);
  expect(draftHeaders()['x-studio-draft-workspace-id']).toBe('other');
  expect(original['x-studio-draft-workspace-id']).toBe('team');
});
