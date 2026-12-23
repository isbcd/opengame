// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { resetAccountSummaryCacheForTest, useAccountSummary } from '../AccountSettings';
import { getPrivateCacheEpoch, getPrivateSwrIdentity, setPrivateSwrIdentity } from '../swrCache';
import { useGameSubmission } from './useGameSubmission';
import { afterEach, expect, it, vi } from 'vitest';
import { createChatOwners, manualSubmission, type ChatSubmission } from '../../../../shared/chat-submission';
import { apiUrl } from '../../../../shared/api-paths';
import { AcceptedChatOutsideScope } from '../../utils/chatResponseScope';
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

for (const operation of ['create', 'remix', 'trailer'] as const) {
  it.each([
    ['first', 'lookup'], ['second', 'lookup'], ['first', 'response'], ['second', 'response'],
    ['first', 'workspace switch'], ['first', 'switch back'],
    ...(operation === 'remix' ? [['first', 'card lookup']] : []),
  ])(
    'preserves the cold ' + operation + ' click when the page publishes %s during %s', async (current, phase) => {
      const delayed = phase !== 'lookup';
      const cardLookup = phase === 'card lookup';
      const workspace = phase === 'workspace switch' ? 'other' : 'shared';
      const keep = current === 'first' && workspace === 'shared' && phase !== 'switch back';
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      setCachedCloudDisklessMode(true);
      resetAccountSummaryCacheForTest();
      setPrivateSwrIdentity(null);
      const epoch = getPrivateCacheEpoch();
      const root = createRoot(document.createElement('div'));
      const summary = (id: string, scope = 'shared') => Response.json({ authenticated: true, user: { id }, activeWorkspace: { id: scope } });
      const first = Promise.withResolvers<Response>();
      const read = vi.fn().mockReturnValueOnce(first.promise).mockImplementation(() => summary(current, workspace));
      const writes: string[] = [];
      const card = Promise.withResolvers<Response>();
      const lookup = vi.fn(() => card.promise);
      const response = Promise.withResolvers<Response>();
      const accepted = vi.fn(() => response.promise);
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        if (url.includes('/account/summary')) return read();
        if (url.endsWith('/card')) return lookup();
        const user = new Headers(init?.headers).get('x-studio-draft-user-id');
        writes.push([getPrivateSwrIdentity(), user].join('/'));
        if (!delayed && current !== user) return Response.json({ code: 'DRAFT_OWNER_MISMATCH', current: { user: current } }, { status: 409 });
        return accepted();
      });
      const intent = gameRemixIntent(cardLookup ? template : { ...template, templatePublicationId: 'published' });
      let click!: () => Promise<unknown>;
      let account!: ReturnType<typeof useAccountSummary>;
      function Page() {
        account = useAccountSummary({ eager: !delayed });
        const capture = useGameSubmission();
        click = () => {
          const submission = capture(operation)!;
          return operation === 'remix' ? intent.copy({}, submission) : operations[operation](submission);
        };
        return null;
      }
      try {
        await act(async () => root.render(createElement(Page)));
        let request!: Promise<unknown>;
        await act(async () => { request = click(); });
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
        expect(writes).toEqual([]);
        if (delayed) {
          first.resolve(summary('first'));
          await vi.waitFor(() => expect(cardLookup ? lookup : accepted).toHaveBeenCalledTimes(1));
        }
        if (phase === 'switch back') {
          read.mockReturnValueOnce(summary('second'));
          await act(async () => { await account.refresh(); });
        }
        if (delayed || current === 'second') await act(async () => { await account.refresh(); });
        await act(async () => {
          if (!delayed) first.resolve(summary('first'));
          if (cardLookup) card.resolve(Response.json({ ...template, templatePublicationId: 'published' }));
          response.resolve(Response.json({ id: 'success' }));
          if (keep) await expect(request).resolves.toEqual({ id: 'success' });
          else if (delayed) await expect(request).rejects.toBeInstanceOf(AcceptedChatOutsideScope);
          else await expect(request).rejects.toMatchObject({ status: 409, code: 'DRAFT_OWNER_MISMATCH' });
        });
        expect(account.account?.userId).toBe(current);
        expect(getPrivateCacheEpoch()).toBeGreaterThan(epoch);
        if (keep && operation === 'remix') await expect(click()).resolves.toEqual({ id: 'success' });
        expect(writes).toEqual([delayed && !cardLookup ? '/first' : current + ':shared/first']);
        expect(accepted).toHaveBeenCalledTimes(delayed || current === 'first' ? 1 : 0);
      } finally {
        act(() => root.unmount());
        resetAccountSummaryCacheForTest();
        setPrivateSwrIdentity(null);
      }
    },
  );
}
