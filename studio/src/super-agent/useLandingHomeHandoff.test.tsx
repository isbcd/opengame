// @vitest-environment happy-dom
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalAgent } from '../../../shared/local-agents';
import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import type { AgentSelection } from './ConversationStream';
import { safeSessionStorage } from '../utils/safeStorage';
import { LANDING_HOME_HANDOFF_POINTER_KEY } from './landingHomeHandoff';
import { useLandingHomeHandoff } from './useLandingHomeHandoff';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  cloud: true,
  currentHref: 'https://open-design.ai/studio/agent?home_handoff=h-model-1&auto_send=1&prompt=fallback+prompt',
  replaceGameUrl: vi.fn((next: string) => {
    mocks.currentHref = new URL(next, 'https://open-design.ai').href;
  }),
  holdSuperAgentHandoff: vi.fn(),
  uploadSuperAgentFile: vi.fn(),
  readLandingHomeHandoff: vi.fn(),
  claimLandingHomeHandoff: vi.fn(),
  deleteLandingHomeHandoff: vi.fn(),
  readHostedAccountSummary: vi.fn(),
}));

vi.mock('../gameHostBoundary/chrome', () => ({
  currentGameUrl: () => new URL(mocks.currentHref),
  replaceGameUrl: (next: string) => mocks.replaceGameUrl(next),
}));
vi.mock('../motion/superAgentHandoff', () => ({
  holdSuperAgentHandoff: (payload: SuperAgentHandoffPayload) => mocks.holdSuperAgentHandoff(payload),
}));
vi.mock('../motion/AccountSettings', () => ({
  readHostedAccountSummary: (...args: unknown[]) => mocks.readHostedAccountSummary(...args),
}));
vi.mock('../utils/cloudRuntime', () => ({
  getCachedCloudDisklessMode: () => mocks.cloud,
}));
vi.mock('./superAgentClient', () => ({
  uploadSuperAgentFile: (file: File) => mocks.uploadSuperAgentFile(file),
}));
vi.mock('./landingHomeHandoff', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./landingHomeHandoff')>();
  return {
    ...actual,
    readLandingHomeHandoff: (id: string) => mocks.readLandingHomeHandoff(id),
    claimLandingHomeHandoff: (id: string, tabId: string) => mocks.claimLandingHomeHandoff(id, tabId),
    deleteLandingHomeHandoff: (id: string) => mocks.deleteLandingHomeHandoff(id),
  };
});

async function flush(ticks = 8) {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('useLandingHomeHandoff', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.clearAllMocks();
    mocks.currentHref = 'https://open-design.ai/studio/agent?home_handoff=h-model-1&auto_send=1&prompt=fallback+prompt';
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    mocks.cloud = true;
    safeSessionStorage()?.removeItem(LANDING_HOME_HANDOFF_POINTER_KEY);
  });

  it.each(['explicit', 'pointer', 'local', 'upload pending', 'upload mismatch', 'model pending', 'model mismatch'])('dispatches once after model selection and upload for %s', async scenario => {
    mocks.cloud = scenario !== 'local';
    if (scenario === 'pointer') {
      mocks.currentHref = 'https://example.test/studio/agent';
      safeSessionStorage()?.setItem(LANDING_HOME_HANDOFF_POINTER_KEY, JSON.stringify({ id: 'h-model-1', createdAt: Date.now() }));
    }
    const file = new File(['img-bytes'], 'card.png', { type: 'image/png' });
    const record = {
      id: 'h-model-1',
      ownerKind: 'authenticated' as const,
      ownerAccountId: 'app-user-1',
      rolloutAutoSend: true,
      prompt: '给我生成一个圣诞节礼物卡片',
      mode: 'website' as const,
      model: 'gpt-6.3-astra',
      media: {},
      files: [file],
    };

    mocks.readHostedAccountSummary.mockResolvedValue({
      state: 'signed-in',
      userId: 'studio-internal-id',
      appUserId: 'app-user-1',
    });
    const pending = scenario.endsWith('pending');
    const mismatch = scenario.endsWith('mismatch');
    if (pending || mismatch) {
      const signedIn = { state: 'signed-in', appUserId: 'app-user-1' };
      mocks.readHostedAccountSummary.mockResolvedValueOnce(signedIn);
      if (scenario.startsWith('model')) mocks.readHostedAccountSummary.mockResolvedValueOnce(signedIn);
      if (pending) mocks.readHostedAccountSummary.mockRejectedValueOnce(new Error('unavailable'));
      else mocks.readHostedAccountSummary.mockResolvedValueOnce({ ...signedIn, appUserId: 'other' });
    }
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({
      status: 'claimed',
      record,
      canAutoSend: true,
    });
    mocks.uploadSuperAgentFile.mockResolvedValue({
      id: 'att-1',
      kind: 'file',
      title: 'card.png',
    });
    mocks.deleteLandingHomeHandoff.mockImplementation(async () => {
      await Promise.resolve();
    });

    const agents: LocalAgent[] = [
      {
        id: 'pilot',
        name: 'Pilot',
        installed: true,
        models: [
          { id: 'default', label: 'Default' },
          { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
        ],
      } as unknown as LocalAgent,
    ];

    const applyPendingHandoff = vi.fn();
    const onChatIdChange = vi.fn();
    let latestModel = '';

    function Harness({ epoch = 1 }) {
      const [selection, setSelection] = useState<AgentSelection>({
        engine: 'pilot',
        model: 'default',
        reasoning: 'default',
      });
      latestModel = selection.model;
      const routedChatIdRef = useRef<string | null>(null);
      useLandingHomeHandoff({
        active: true,
        agents,
        agentsLoaded: true,
        chatId: null,
        cloudGuest: false,
        cloudAccountEpoch: epoch,
        selection,
        routedChatIdRef,
        setSelection,
        onChatIdChange,
        applyPendingHandoff,
      });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    await flush(12);

    if (pending || mismatch) {
      expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
      expect(applyPendingHandoff).not.toHaveBeenCalled();
      expect(mocks.deleteLandingHomeHandoff).toHaveBeenCalledTimes(mismatch ? 1 : 0);
      if (mismatch) return;
      expect(mocks.replaceGameUrl).not.toHaveBeenCalled();
      mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: false });
      await act(async () => { root.render(<Harness epoch={2} />); });
      await flush();
      expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autoSend: false }));
      return;
    }
    expect(latestModel).toBe('gpt-6.3-astra');
    expect(mocks.claimLandingHomeHandoff).toHaveBeenCalledTimes(1);
    expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(1);
    expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledTimes(1);
    const dispatched = mocks.holdSuperAgentHandoff.mock.calls[0]?.[0] as SuperAgentHandoffPayload;
    expect(dispatched.autoSend).toBe(scenario === 'explicit');
    expect(dispatched.prompt).toBe('给我生成一个圣诞节礼物卡片');
    expect(dispatched.attachments).toEqual([{ id: 'att-1', kind: 'file', title: 'card.png' }]);
    expect(mocks.deleteLandingHomeHandoff).toHaveBeenCalledWith('h-model-1');
    expect(applyPendingHandoff).toHaveBeenCalledTimes(1);
  });

  it.each(['legacy decision', 'start timeout', 'disabled flow'])('ignores stale pointers after %s', async () => {
    safeSessionStorage()?.setItem(LANDING_HOME_HANDOFF_POINTER_KEY, JSON.stringify({ id: 'old', createdAt: Date.now() }));
    mocks.currentHref = 'https://example.test/studio/agent?prompt=legacy&auto_send=1';
    mocks.readLandingHomeHandoff.mockResolvedValue({ id: 'old', rolloutAutoSend: true, prompt: 'other' });
    function Harness() {
      const [selection, setSelection] = useState<AgentSelection>({ engine: 'pilot', model: 'default', reasoning: 'default' });
      useLandingHomeHandoff({ active: true, agents: [], agentsLoaded: true, chatId: null, cloudGuest: false,
        cloudAccountEpoch: 1, selection, setSelection, routedChatIdRef: useRef(null),
        onChatIdChange: vi.fn(), applyPendingHandoff: vi.fn() });
      return null;
    }
    await act(async () => { root.render(<Harness />); });
    await flush();
    expect(mocks.readLandingHomeHandoff).not.toHaveBeenCalled();
    expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: 'legacy', autoSend: false }));
  });

  it('does not stall when agentsLoaded becomes true while readHostedAccountSummary is in flight', async () => {
    const record = {
      id: 'h-slow-agents',
      ownerKind: 'authenticated' as const,
      ownerAccountId: 'app-user-1',
      rolloutAutoSend: true,
      prompt: '慢加载模型列表也要自动发',
      mode: 'website' as const,
      model: 'gpt-6.3-astra',
      media: {},
      files: [],
    };
    mocks.currentHref = 'https://open-design.ai/studio/agent?home_handoff=h-slow-agents&auto_send=1';

    let resolveAccount!: (val: unknown) => void;
    mocks.readHostedAccountSummary
      .mockImplementationOnce(() => new Promise(resolve => { resolveAccount = resolve; }))
      .mockResolvedValue({ state: 'signed-in', userId: 'studio-u1', appUserId: 'app-user-1' });
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: true });
    mocks.deleteLandingHomeHandoff.mockResolvedValue(undefined);

    const agents: LocalAgent[] = [
      {
        id: 'pilot',
        name: 'Pilot',
        installed: true,
        models: [
          { id: 'default', label: 'Default' },
          { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
        ],
      } as unknown as LocalAgent,
    ];

    const applyPendingHandoff = vi.fn();
    let setLoadedExternal!: (v: boolean) => void;

    function Harness() {
      const [loaded, setLoaded] = useState(false);
      setLoadedExternal = setLoaded;
      const [selection, setSelection] = useState<AgentSelection>({
        engine: 'pilot',
        model: 'gpt-6.3-astra',
        reasoning: 'default',
      });
      const routedChatIdRef = useRef<string | null>(null);
      useLandingHomeHandoff({
        active: true,
        agents: loaded ? agents : [],
        agentsLoaded: loaded,
        chatId: null,
        cloudGuest: false,
        cloudAccountEpoch: 1,
        selection,
        routedChatIdRef,
        setSelection,
        onChatIdChange: vi.fn(),
        applyPendingHandoff,
      });
      return null;
    }

    await act(async () => { root.render(<Harness />); });
    await flush(4);
    // Flip agentsLoaded to true while readHostedAccountSummary is still pending
    await act(async () => { setLoadedExternal(true); });
    await flush(4);
    // Now resolve account summary
    await act(async () => {
      resolveAccount({ state: 'signed-in', userId: 'studio-u1', appUserId: 'app-user-1' });
    });
    await flush(10);

    expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledTimes(1);
    const dispatched = mocks.holdSuperAgentHandoff.mock.calls[0]?.[0] as SuperAgentHandoffPayload;
    expect(dispatched.autoSend).toBe(true);
    expect(applyPendingHandoff).toHaveBeenCalledTimes(1);
  });

  it('retries and dispatches once when account transitions from pending to signed-in mid-flight', async () => {
    const record = {
      id: 'h-pending-acct',
      ownerKind: 'authenticated' as const,
      ownerAccountId: 'app-user-2',
      rolloutAutoSend: true,
      prompt: '账号晚到也要自动发',
      mode: 'website' as const,
      media: {},
      files: [],
    };
    mocks.currentHref = 'https://open-design.ai/studio/agent?home_handoff=h-pending-acct&auto_send=1';

    let resolveFirstAccount!: (val: unknown) => void;
    let callCount = 0;
    mocks.readHostedAccountSummary.mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise(resolve => { resolveFirstAccount = resolve; });
      }
      return Promise.resolve({ state: 'signed-in', userId: 'studio-u2', appUserId: 'app-user-2' });
    });
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: true });
    mocks.deleteLandingHomeHandoff.mockResolvedValue(undefined);

    const applyPendingHandoff = vi.fn();
    let bumpEpoch!: () => void;

    function Harness() {
      const [epoch, setEpoch] = useState(1);
      bumpEpoch = () => setEpoch(e => e + 1);
      const [selection, setSelection] = useState<AgentSelection>({
        engine: 'pilot',
        model: 'default',
        reasoning: 'default',
      });
      const routedChatIdRef = useRef<string | null>(null);
      useLandingHomeHandoff({
        active: true,
        agents: [],
        agentsLoaded: true,
        chatId: null,
        cloudGuest: false,
        cloudAccountEpoch: epoch,
        selection,
        routedChatIdRef,
        setSelection,
        onChatIdChange: vi.fn(),
        applyPendingHandoff,
      });
      return null;
    }

    await act(async () => { root.render(<Harness />); });
    await flush(4);
    // Account epoch updates while first readHostedAccountSummary is still in flight
    await act(async () => { bumpEpoch(); });
    await flush(4);
    // First read resolves as signed-out (pending) -> triggers queued retry -> second read is signed-in
    await act(async () => {
      resolveFirstAccount({ state: 'signed-out' });
    });
    await flush(12);

    expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledTimes(1);
    const dispatched = mocks.holdSuperAgentHandoff.mock.calls[0]?.[0] as SuperAgentHandoffPayload;
    expect(dispatched.autoSend).toBe(true);
    expect(applyPendingHandoff).toHaveBeenCalledTimes(1);
  });

  it('ignores a guest handoff opened in another tab without claiming, uploading, displaying, or deleting the draft', async () => {
    const file = new File(['guest-secret'], 'secret.png', { type: 'image/png' });
    const record = {
      id: 'h-guest-other-tab',
      ownerKind: 'guest' as const,
      ownerAccountId: null,
      rolloutAutoSend: true,
      prompt: '游客在别的标签页不能偷看或上传',
      mode: 'website' as const,
      media: {},
      files: [file],
    };
    mocks.currentHref = 'https://open-design.ai/studio/agent?home_handoff=h-guest-other-tab&auto_send=1';
    mocks.readLandingHomeHandoff.mockResolvedValue(record);

    const applyPendingHandoff = vi.fn();
    function Harness() {
      const [selection, setSelection] = useState<AgentSelection>({
        engine: 'pilot',
        model: 'default',
        reasoning: 'default',
      });
      const routedChatIdRef = useRef<string | null>(null);
      useLandingHomeHandoff({
        active: true,
        agents: [],
        agentsLoaded: true,
        chatId: null,
        cloudGuest: false,
        cloudAccountEpoch: 1,
        selection,
        routedChatIdRef,
        setSelection,
        onChatIdChange: vi.fn(),
        applyPendingHandoff,
      });
      return null;
    }

    await act(async () => { root.render(<Harness />); });
    await flush(8);

    expect(mocks.claimLandingHomeHandoff).not.toHaveBeenCalled();
    expect(mocks.uploadSuperAgentFile).not.toHaveBeenCalled();
    expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
    expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
    expect(applyPendingHandoff).not.toHaveBeenCalled();
  });

  it('prefills without auto-sending when rollout.autoSend is not strictly true even if URL has auto_send=1', async () => {
    const record = {
      id: 'h-rollout-off',
      ownerKind: 'authenticated' as const,
      ownerAccountId: 'app-user-1',
      rolloutAutoSend: false,
      prompt: '开关关闭时只预填不自动发',
      mode: 'website' as const,
      media: {},
      files: [],
    };
    mocks.currentHref = 'https://open-design.ai/studio/agent?home_handoff=h-rollout-off&auto_send=1';
    mocks.readHostedAccountSummary.mockResolvedValue({
      state: 'signed-in',
      userId: 'studio-u1',
      appUserId: 'app-user-1',
    });
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: true });
    mocks.deleteLandingHomeHandoff.mockResolvedValue(undefined);

    const applyPendingHandoff = vi.fn();
    function Harness() {
      const [selection, setSelection] = useState<AgentSelection>({
        engine: 'pilot',
        model: 'default',
        reasoning: 'default',
      });
      const routedChatIdRef = useRef<string | null>(null);
      useLandingHomeHandoff({
        active: true,
        agents: [],
        agentsLoaded: true,
        chatId: null,
        cloudGuest: false,
        cloudAccountEpoch: 1,
        selection,
        routedChatIdRef,
        setSelection,
        onChatIdChange: vi.fn(),
        applyPendingHandoff,
      });
      return null;
    }

    await act(async () => { root.render(<Harness />); });
    await flush(10);

    expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledTimes(1);
    const dispatched = mocks.holdSuperAgentHandoff.mock.calls[0]?.[0] as SuperAgentHandoffPayload;
    expect(dispatched.autoSend).toBe(false);
    expect(dispatched.prompt).toBe('开关关闭时只预填不自动发');
  });
});
