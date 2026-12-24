import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatHeaders } from '../../../../../shared/chat-submission.ts';
import { createGameApi } from '../api/index.ts';
import { apiUrl } from '../api/paths.ts';
import { captureChatSubmission } from './runtime.ts';
import { mount, signedIn } from './fixture.mjs';

for (const basePath of ['/', '/studio']) {
  test(basePath + ' keeps the initial chat owner through login, renewal, a failed read and account changes', async t => {
    const { account, host, state } = await mount(t, undefined, { basePath });
    const pending = captureChatSubmission();
    state.change(signedIn());
    const version = account.workspaceVersion();
    host.session.getAccount.mock.mockImplementationOnce(async () => { throw new TypeError('Offline'); });
    await account.refresh();
    assert.equal(account.workspaceVersion(), version);
    assert.equal(account.read().state, 'signed-in');
    await account.refresh();
    state.change(signedIn('next'));
    state.change({ ...signedIn('next'), user: { id: 'other' } });
    const received = [];
    const api = createGameApi({
      origin: 'https://game.invalid', account, signal: host.signal,
      sdk: { fetch: async (_url, init) => {
        const headers = new Headers(init.headers);
        received.push([headers.get('x-studio-draft-user-id'), headers.get('x-studio-draft-workspace-id')]);
        return Response.json({});
      } },
    });
    for (const submission of [pending, captureChatSubmission()]) {
      await api.request(apiUrl('super-agent/chats'), { method: 'POST', headers: await chatHeaders(submission), body: '{}' });
    }
    assert.deepEqual(received, [['user', 'first'], ['other', 'next']]);
  });
}

for (const basePath of ['/', '/studio']) {
  test(basePath + ' pins a signed-in user even when the host omits the workspace', async t => {
    const initial = signedIn();
    delete initial.workspace;
    const { state } = await mount(t, initial, { basePath });
    const pending = captureChatSubmission();
    const headers = await chatHeaders(pending);
    assert.equal(headers['x-studio-draft-user-id'], 'user');
    assert.equal(headers['x-studio-draft-workspace-id'], undefined);
    state.change({ ...signedIn(), user: { id: 'other' } });
    assert.deepEqual(await chatHeaders(pending), headers);
    assert.equal((await chatHeaders(captureChatSubmission()))['x-studio-draft-user-id'], 'other');
  });
}
