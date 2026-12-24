// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { safeSessionStorage } from '../utils/safeStorage';
import { buildHandoffDraftSeed, type LandingEntry } from './optimisticHandoff';
import { flush, LandingHarness, type HandoffHarnessControls } from './landingHandoff.testHarness';

const mocks = vi.hoisted(() => ({
  href: '', account: vi.fn(), hold: vi.fn(), read: vi.fn(), claim: vi.fn(), remove: vi.fn(), upload: vi.fn(),
}));
vi.mock('../gameHostBoundary/chrome', () => ({
  currentGameUrl: () => new URL(mocks.href),
  replaceGameUrl: (next: string) => { mocks.href = new URL(next, mocks.href).href; },
}));
vi.mock('../motion/superAgentHandoff', () => ({ holdSuperAgentHandoff: mocks.hold }));
vi.mock('../motion/AccountSettings', () => ({ readHostedAccountSummary: mocks.account }));
vi.mock('../utils/cloudRuntime', () => ({ getCachedCloudDisklessMode: () => true }));
vi.mock('./superAgentClient', () => ({ uploadSuperAgentFile: mocks.upload }));
vi.mock('./landingHomeHandoff', async importOriginal => ({
  ...await importOriginal<typeof import('./landingHomeHandoff')>(),
  readLandingHomeHandoff: mocks.read, claimLandingHomeHandoff: mocks.claim, deleteLandingHomeHandoff: mocks.remove,
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  safeSessionStorage()?.clear();
});

function setup(autoSend = false) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const storage = safeSessionStorage()!;
  storage.clear();
  const id = 'homepage';
  const workspace = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  mocks.href = 'https://example.test/agent?home_handoff=' + id;
  const record = { id, ownerKind: 'authenticated', ownerAccountId: 'app-A', ownerWorkspaceId: workspace,
    prompt: 'original', createdAt: Date.now(), files: [new File(['a'], 'a.txt')], media: { ratio: '16:9' }, rolloutAutoSend: autoSend };
  mocks.read.mockResolvedValue(record);
  mocks.claim.mockResolvedValue({ status: 'claimed', record, canAutoSend: autoSend });
  mocks.account.mockResolvedValue({ state: 'signed-in', appUserId: 'app-A', userId: 'A', activeWorkspace: { id: workspace } });
  mocks.upload.mockResolvedValue({ kind: 'file', id: 'file', title: 'a.txt' });
  const root = createRoot(document.createElement('div'));
  const controls = {} as HandoffHarnessControls;
  const notice = vi.fn();
  const mount = async (key: number) => {
    await act(async () => root.render(<LandingHarness key={key} controls={controls} onNotice={notice} applyPendingHandoff={vi.fn()} />));
    await flush();
    return mocks.hold.mock.lastCall?.[0] as LandingEntry;
  };
  return { mount, storage, controls, notice, workspace, close: () => act(async () => root.unmount()) };
}

it.each(['original', 'edited', 'new text', 'new attachment', 'quota', 'auto'])(
  'pins the homepage submission before a slow response and reload for %s', async mode => {
    const { mount, storage, controls, notice, close } = setup(mode === 'auto');
    try {
      const entry = await mount(1);
      const first = buildHandoffDraftSeed(1, entry);
      const text = mode === 'original' || mode === 'auto' ? entry.prompt : 'edited';
      const files = entry.attachments!;
      expect(files).toHaveLength(1);
      if (mode === 'quota') {
        vi.spyOn(storage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
        expect(first.prepareLanding?.(text, files)).toBe(false);
        expect(notice).toHaveBeenCalledWith('Your prompt was not saved. Copy it before leaving this page.');
        return;
      }
      const request = mode === 'auto' ? entry.requestId : first.prepareLanding?.(text, files);
      expect(request).toBe(entry.requestId);
      mocks.href = 'https://example.test/agent';
      const restored = await mount(2);
      expect(restored.prompt).toBe(text);
      expect(restored.autoSend).toBe(false);
      expect(restored.hiddenInstructions).toBe(entry.hiddenInstructions);
      const retry = buildHandoffDraftSeed(2, restored);
      const nextText = mode === 'new text' ? 'changed again' : text;
      const nextFiles = mode === 'new attachment' ? [] : restored.attachments!;
      const next = retry.prepareLanding?.(nextText, nextFiles);
      expect(typeof next).toBe('string');
      expect(next === request).toBe(!mode.startsWith('new'));
      expect(retry.prepareLanding?.(nextText, nextFiles)).toBe(next);
      await controls.onSent?.(next as string);
      expect(storage.getItem('om:studio:landing-draft:v1')).toBeNull();
    } finally { await close(); }
  },
);

it.each(['skew1', 'skew2', 'skew3', 'different workspace', 'unpublished', 'restored', 'normal'])(
  'uses one verified account for the homepage and the submission on %s', async mode => {
    const { mount, workspace, notice, close } = setup();
    const { setPrivateSwrIdentity } = await import('../motion/swrCache');
    const publish = (userId: string) => setPrivateSwrIdentity({ userId, workspaceId: mode === 'different workspace' ? 'another' : workspace });
    try {
      if (mode !== 'unpublished') publish(mode.startsWith('skew') ? 'B' : 'A');
      if (mode === 'skew1') publish('A');
      if (mode === 'skew3') mocks.account.mockResolvedValue({ state: 'signed-in', userId: 'B', appUserId: 'app-B', activeWorkspace: { id: workspace } });
      const entry = await mount(1);
      if (['skew2', 'skew3', 'different workspace'].includes(mode)) {
        expect(mocks.hold).not.toHaveBeenCalled();
        expect(mocks.upload).not.toHaveBeenCalled();
        expect(mocks.remove).not.toHaveBeenCalled();
        expect(notice).toHaveBeenCalledWith('Switch back to the original account and workspace to retrieve your prompt.');
        return;
      }
      expect(entry.submission?.binding.owner).toEqual({ user: 'A', workspace });
      expect(mocks.hold).toHaveBeenCalledTimes(1);
      if (mode === 'restored') {
        mocks.href = 'https://example.test/agent';
        const restored = await mount(2);
        expect(restored.submission?.binding.owner).toEqual({ user: 'A', workspace });
      }
    } finally { await close(); setPrivateSwrIdentity(null); }
  },
);
