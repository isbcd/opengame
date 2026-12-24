// @vitest-environment happy-dom
import { mocks, root } from './useLandingHomeHandoff.testSetup';
import { act, useRef, useState } from 'react';
import { expect, it, vi } from 'vitest';
import type { AgentSelection } from './ConversationStream';
import { flush } from './landingHandoff.testHarness';
import { useLandingHomeHandoff } from './useLandingHomeHandoff';

it.each(['same', 'user', 'workspace', 'error then user', 'unavailable then user', 'still signed out'])(
  'keeps an authenticated homepage draft private during silent sign-in on %s', async scenario => {
    const { IDBFactory } = await import('fake-indexeddb');
    const actual = await vi.importActual<typeof import('./landingHomeHandoff')>('./landingHomeHandoff');
    vi.stubGlobal('indexedDB', new IDBFactory());
    const id = 'h-model-1';
    const space = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('opendesign.home-studio-handoff.v1', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('drafts', { keyPath: 'id' });
      open.onerror = () => reject(open.error);
      open.onsuccess = () => resolve(open.result);
    });
    const original = { id, ownerKind: 'authenticated', ownerAccountId: 'A', ownerWorkspaceId: space,
      createdAt: Date.now(), prompt: 'Original account text', files: [{ name: 'a.txt', blob: new Blob(['private']) }] };
    db.transaction('drafts', 'readwrite').objectStore('drafts').put(original);
    const readRaw = () => new Promise<Record<string, unknown>>((resolve, reject) => {
      const request = db.transaction('drafts').objectStore('drafts').get(id);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const notice = vi.fn();
    mocks.readLandingHomeHandoff.mockReset().mockImplementation(actual.readLandingHomeHandoff);
    mocks.claimLandingHomeHandoff.mockReset().mockImplementation(actual.claimLandingHomeHandoff);
    mocks.deleteLandingHomeHandoff.mockReset().mockImplementation(actual.deleteLandingHomeHandoff);
    mocks.uploadSuperAgentFile.mockReset().mockResolvedValue({ kind: 'file', id: 'upload', title: 'a.txt' });
    const read = mocks.readHostedAccountSummary.mockReset().mockResolvedValue({ state: 'signed-out' });
    function Harness({ epoch, guest }: { epoch: number; guest: boolean }) {
      const [selection, setSelection] = useState<AgentSelection>({ engine: 'pilot', model: 'default', reasoning: 'default' });
      useLandingHomeHandoff({ active: true, agents: [], agentsLoaded: true, chatId: null, cloudGuest: guest,
        cloudAccountEpoch: epoch, selection, setSelection, markModelPicked: vi.fn(), routedChatIdRef: useRef(null),
        onChatIdChange: vi.fn(), applyPendingHandoff: vi.fn(), onNotice: notice });
      return null;
    }
    const render = async (epoch: number, guest = false) => {
      await act(async () => root.render(<Harness epoch={epoch} guest={guest} />));
      await flush();
    };
    try {
      await render(1, true);
      await render(2, true);
      expect(mocks.claimLandingHomeHandoff).not.toHaveBeenCalled();
      expect(mocks.uploadSuperAgentFile).not.toHaveBeenCalled();
      expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
      const saved = await readRaw();
      expect(saved).toMatchObject({ id, ownerAccountId: 'A', ownerWorkspaceId: space, prompt: original.prompt });
      expect(saved).not.toHaveProperty('guestIdentityUncertain');
      expect(saved).not.toHaveProperty('processingTabId');
      if (scenario === 'still signed out') return;
      if (scenario.includes('then')) {
        if (scenario.startsWith('error')) read.mockRejectedValueOnce(new Error('offline'));
        else read.mockResolvedValueOnce({ state: 'unavailable' });
        await render(3);
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
        expect(mocks.claimLandingHomeHandoff).not.toHaveBeenCalled();
      }
      const userId = scenario.endsWith('user') ? 'B' : 'A';
      read.mockResolvedValue({ state: 'signed-in', appUserId: userId, userId,
        activeWorkspace: { id: scenario === 'workspace' ? 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb' : space } });
      await render(4);
      await vi.waitFor(() => expect(notice.mock.calls.length + mocks.holdSuperAgentHandoff.mock.calls.length +
        mocks.deleteLandingHomeHandoff.mock.calls.length).toBeGreaterThan(0));
      await flush();
      const expected = scenario === 'same' ? 1 : 0;
      expect.soft(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(expected);
      expect.soft(mocks.holdSuperAgentHandoff).toHaveBeenCalledTimes(expected);
      if (expected) expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledWith(expect.objectContaining({ prompt: original.prompt, autoSend: false }));
    } finally {
      db.close();
      vi.unstubAllGlobals();
    }
  },
);
