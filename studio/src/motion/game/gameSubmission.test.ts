// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { createChatOwners, manualSubmission, type ChatSubmission } from '../../../../shared/chat-submission';
import { apiUrl } from '../../../../shared/api-paths';
import { chatConflict } from '../../utils/chatConflict';
import { setCachedCloudDisklessMode } from '../../utils/cloudRuntime';
import { gameApi, gameRemixIntent } from './gameCatalogRuntime';

afterEach(() => {
  vi.unstubAllGlobals();
  setCachedCloudDisklessMode(null);
});

const brief = { prompt: 'Keep my draft', genre: null, style: null, setting: null, multiplayer: false };
const template = { id: 'starter', source: 'template' as const };
const operations = {
  create: (owner: ChatSubmission) => gameApi.create(brief, owner),
  community: (owner: ChatSubmission) => gameApi.create({ ...brief, prompt: 'Forest race' }, owner),
  remix: (owner: ChatSubmission) => gameRemixIntent(template).copy({ ready: true }, owner),
  trailer: (owner: ChatSubmission) => gameApi.startTrailer('copy', owner),
};

for (const [operation, send] of Object.entries(operations)) {
  it.each(['account', 'workspace'])('keeps the original ' + operation + ' submission across a %s change', async change => {
    setCachedCloudDisklessMode(true);
    const owners = createChatOwners();
    owners.update('first', 'shared');
    const original = owners.capture();
    const current = change === 'account'
      ? { user: 'second', workspace: 'shared', label: 'Second' }
      : { user: 'first', workspace: 'other', label: 'First' };
    const written: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/card')) return Response.json(template);
      const headers = new Headers(init?.headers);
      const user = headers.get('x-studio-draft-user-id');
      const workspace = headers.get('x-studio-draft-workspace-id');
      if (user && (current.user !== user || current.workspace !== workspace)) {
        return Response.json({ current, code: change === 'account' ? 'DRAFT_OWNER_MISMATCH' : 'DRAFT_WORKSPACE_MISMATCH' }, { status: 409 });
      }
      written.push(String(init?.body));
      return Response.json({});
    });
    owners.update(current.user, current.workspace);
    const error = await send(original).catch(reason => reason);
    expect(written).toEqual([]);
    expect(error).toMatchObject({ status: 409, current });
    const message = chatConflict(error, key => key, original);
    expect(message).toContain(change === 'account' ? 'charge its credits' : 'Refresh');
    await expect(send(original)).rejects.toMatchObject({ status: 409 });
    expect(written).toEqual([]);
    await send(change === 'account' ? manualSubmission(original)! : owners.capture());
    expect(written).toHaveLength(1);
  });
}

it('reuses a completed copy only for the same user and workspace, including after renewal', async () => {
  const owners = createChatOwners();
  const intent = gameRemixIntent({ ...template, templatePublicationId: 'pin' });
  const ids: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    ids.push(JSON.parse(String(init.body)).requestId);
    return Response.json({ game: { id: String(ids.length) } });
  });
  for (const [user, workspace, expected] of [['a', 's', '1'], ['a', 's', '1'], ['b', 's', '2'], ['b', 't', '3']]) {
    owners.update(user, workspace);
    expect((await intent.copy({}, owners.capture())).game.id).toBe(expected);
  }
  expect(new Set(ids).size).toBe(3);
});

it('does not send an unconfirmed click and allows a guest to bind once before retrying', async () => {
  const owners = createChatOwners(async () => undefined);
  const cold = owners.capture();
  const guest = owners.capture(true);
  const fetch = vi.fn(async () => Response.json({}));
  vi.stubGlobal('fetch', fetch);
  owners.update('first');
  await expect(gameApi.create(brief, cold)).rejects.toThrow('Could not update account');
  owners.update('second');
  await gameApi.create(brief, guest);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(apiUrl('/games'), expect.objectContaining({ headers: expect.objectContaining({
    'x-studio-draft-state': 'user-only', 'x-studio-draft-user-id': 'first',
  }) }));
});

it('keeps user-only hosts user-only when the user accepts the new account', async () => {
  const owners = createChatOwners();
  owners.update('first');
  const original = owners.capture();
  chatConflict({ status: 409, code: 'DRAFT_OWNER_MISMATCH', current: {
    user: 'second', workspace: 'server-workspace', label: 'Second',
  } }, key => key, original);
  const fetch = vi.fn(async () => Response.json({}));
  vi.stubGlobal('fetch', fetch);
  await gameApi.create(brief, manualSubmission(original));
  expect(fetch).toHaveBeenCalledWith(apiUrl('/games'), expect.objectContaining({ headers: expect.objectContaining({
    'x-studio-draft-state': 'user-only', 'x-studio-draft-user-id': 'second',
  }) }));
});
