// @vitest-environment happy-dom
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalAgent } from '../../../shared/local-agents';
import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import { safeSessionStorage } from '../utils/safeStorage';
import type { AgentSelection } from './ConversationStream';
import { LANDING_HOME_HANDOFF_POINTER_KEY } from './landingHomeHandoff';
import { landingSubmissionGuard, useLandingHomeHandoff } from './useLandingHomeHandoff';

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

interface HandoffHarnessControls {
  setEpoch: (epoch: number) => void;
  setAgentsLoaded: (loaded: boolean) => void;
}

function HandoffHarness({
  controls,
  applyPendingHandoff,
  initialAgentsLoaded = true,
}: {
  controls: HandoffHarnessControls;
  applyPendingHandoff: () => void;
  initialAgentsLoaded?: boolean;
}) {
  const [epoch, setEpoch] = useState(1);
  const [agentsLoaded, setAgentsLoaded] = useState(initialAgentsLoaded);
  controls.setEpoch = setEpoch;
  controls.setAgentsLoaded = setAgentsLoaded;
  const [selection, setSelection] = useState<AgentSelection>({
    engine: 'pilot',
    model: 'default',
    reasoning: 'default',
  });
  const routedChatIdRef = useRef<string | null>(null);
  const markModelPicked = useRef(() => {}).current;
  const onChatIdChange = useRef(() => {}).current;
  useLandingHomeHandoff({
    active: true,
    agents: [],
    agentsLoaded,
    chatId: null,
    cloudGuest: false,
    cloudAccountEpoch: epoch,
    selection,
    routedChatIdRef,
    setSelection,
    markModelPicked,
    onChatIdChange,
    applyPendingHandoff,
  });
  return null;
}

describe('useLandingHomeHandoff', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.clearAllMocks();
    safeSessionStorage()?.clear();
    mocks.currentHref = 'https://open-design.ai/studio/agent?home_handoff=h-model-1&auto_send=1&prompt=fallback+prompt';
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    mocks.cloud = true;
  });

  it.each(['explicit', 'queued account', 'queued workspace', 'queued pending', 'pointer', 'local', 'upload pending', 'upload mismatch', 'model pending', 'model mismatch'])('dispatches once after model selection and upload for %s', async scenario => {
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
      mode: 'media' as const,
      model: 'doubao-seedance-2-5-260628',
      media: {},
      files: [file],
    };

    mocks.readHostedAccountSummary.mockResolvedValue({
      state: 'signed-in', activeWorkspace: { id: 'workspace' },
      userId: 'studio-internal-id',
      appUserId: 'app-user-1',
    });
    const pending = scenario.endsWith('pending') && scenario !== 'queued pending';
    const mismatch = scenario.endsWith('mismatch');
    if (pending || mismatch) {
      const signedIn = { state: 'signed-in', activeWorkspace: { id: 'workspace' }, appUserId: 'app-user-1' };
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
        name: 'Cloud',
        icon: 'cloud',
        installed: true,
        models: [
          { id: 'default', label: 'Default' },
          { id: 'bytedance/doubao-seedance-2-5-260628', label: 'Seedance 2.5' },
        ],
      } as unknown as LocalAgent,
    ];

    const applyPendingHandoff = vi.fn();
    const onChatIdChange = vi.fn();
    const markModelPicked = vi.fn();
    const harness = { latestModel: '' };

    function Harness({ epoch = 1 }) {
      const [selection, setSelection] = useState<AgentSelection>({
        engine: 'pilot',
        model: 'default',
        reasoning: 'default',
      });
      harness.latestModel = selection.model;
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
        markModelPicked,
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
    expect(harness.latestModel).toBe('bytedance/doubao-seedance-2-5-260628');
    expect(markModelPicked).toHaveBeenCalledTimes(1);
    expect(mocks.claimLandingHomeHandoff).toHaveBeenCalledTimes(1);
    expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(1);
    expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledTimes(1);
    const dispatched = mocks.holdSuperAgentHandoff.mock.calls[0]?.[0] as SuperAgentHandoffPayload;
    expect(dispatched.autoSend).toBe(scenario === 'explicit' || scenario.startsWith('queued'));
    if (dispatched.autoSend) {
      const guard = landingSubmissionGuard({ ...dispatched });
      expect(guard).toBeDefined();
      if (scenario.startsWith('queued')) {
        if (scenario === 'queued pending') mocks.readHostedAccountSummary.mockRejectedValueOnce(new Error('unavailable'));
        else mocks.readHostedAccountSummary.mockResolvedValueOnce({ state: 'signed-in',
          appUserId: scenario === 'queued account' ? 'other' : 'app-user-1',
          activeWorkspace: { id: scenario === 'queued workspace' ? 'other' : 'workspace' } });
      }
      expect(await guard!()).toBe(scenario === 'explicit');
      expect(await guard!()).toBe(false);
      if (scenario === 'queued pending') {
        expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
        return;
      }
    }
    expect(dispatched.prompt).toBe(record.prompt);
    expect(dispatched.mode).toBe('media');
    expect(dispatched.contextTags).toContainEqual({
      kind: 'param',
      label: 'doubao-seedance-2-5-260628',
      source: 'explicit',
      optionKey: 'model',
    });
    expect(dispatched.attachments).toEqual([{ id: 'att-1', kind: 'file', title: 'card.png' }]);
    expect(mocks.deleteLandingHomeHandoff).toHaveBeenCalledWith('h-model-1');
    expect(applyPendingHandoff).toHaveBeenCalledTimes(1);
  });

  it.each(['legacy decision', 'start timeout', 'disabled flow', 'remix'])('ignores stale pointers after %s', async scenario => {
    safeSessionStorage()?.setItem(LANDING_HOME_HANDOFF_POINTER_KEY, JSON.stringify({ id: 'old', createdAt: Date.now() }));
    mocks.currentHref = scenario === 'remix'
      ? 'https://example.test/studio/agent?remix=game'
      : 'https://example.test/studio/agent?prompt=legacy&auto_send=1';
    mocks.readLandingHomeHandoff.mockResolvedValue({ id: 'old', rolloutAutoSend: true, prompt: 'other' });
    function Harness() {
      const [selection, setSelection] = useState<AgentSelection>({ engine: 'pilot', model: 'default', reasoning: 'default' });
      useLandingHomeHandoff({ active: true, agents: [], agentsLoaded: true, chatId: null, cloudGuest: false,
        cloudAccountEpoch: 1, selection, setSelection, markModelPicked: vi.fn(), routedChatIdRef: useRef(null),
        onChatIdChange: vi.fn(), applyPendingHandoff: vi.fn() });
      return null;
    }
    await act(async () => { root.render(<Harness />); });
    await flush();
    expect(mocks.readLandingHomeHandoff).not.toHaveBeenCalled();
    expect(safeSessionStorage()?.getItem(LANDING_HOME_HANDOFF_POINTER_KEY)).toBeNull();
    if (scenario === 'remix') expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
    else expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: 'legacy', autoSend: false }));
  });

  it.each(['early', 'after', 'silent', 'guest', 'workspace', 'mode', 'offline', 'emptyAfter', 'noAccount', 'noWorkspace', 'reauthGuest', 'abort', 'read error'])('protects the claimed owner on %s recovery', async scenario => {
    const id = 'h-model-1';
    safeSessionStorage()?.setItem(LANDING_HOME_HANDOFF_POINTER_KEY, JSON.stringify({ id, createdAt: Date.now() }));
    if (scenario === 'mode') mocks.currentHref = 'https://example.test/agent?mode=game';
    const record = { id, ownerKind: 'guest', ownerAccountId: null, rolloutAutoSend: true,
      prompt: 'original', files: [new File(['a'], 'a.txt')], media: {}, model: 'wanted' };
    let account = 'first', workspace = 'original', reads = 0, claims = 0;
    let rejectRead!: (error: Error) => void;
    mocks.readHostedAccountSummary.mockImplementation(async () => {
      reads++;
      if (reads === 2 && scenario === 'reauthGuest') return { state: 'reauth-required' };
      if (scenario === 'noAccount') return { state: 'signed-in', activeWorkspace: { id: workspace } };
      if (scenario === 'noWorkspace' || (scenario === 'emptyAfter' && reads >= 2)) return { state: 'signed-in', appUserId: account };
      if (scenario === 'offline' && reads >= 2) throw new Error('unavailable');
      if (reads === 3 && ['early', 'after', 'guest'].includes(scenario)) {
        return new Promise((_, reject) => { rejectRead = reject; });
      }
      return { state: 'signed-in', appUserId: account, activeWorkspace: { id: workspace } };
    });
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockImplementation(async () => ({ status: 'claimed', record, canAutoSend: ++claims === 1 }));
    if (scenario === 'abort') mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'unavailable' });
    if (scenario === 'read error') mocks.readLandingHomeHandoff.mockResolvedValue('unavailable');
    mocks.uploadSuperAgentFile.mockImplementation(async () => {
      if (scenario === 'workspace') workspace = 'another';
      if (scenario === 'silent') account = 'second';
      return { id: 'file', kind: 'file', title: 'a.txt' };
    });
    const agents = [{ id: 'pilot', models: [{ id: 'wanted', label: 'Wanted' }] }] as LocalAgent[];
    function Harness({ epoch }: { epoch: number }) {
      const [selection, setSelection] = useState<AgentSelection>({ engine: 'pilot', model: 'default', reasoning: 'default' });
      useLandingHomeHandoff({ active: true, agents, agentsLoaded: true, chatId: null, cloudGuest: false, cloudAccountEpoch: epoch,
        selection, setSelection, markModelPicked: vi.fn(), routedChatIdRef: useRef(null), onChatIdChange: vi.fn(), applyPendingHandoff: vi.fn() });
      return null;
    }
    const render = async (epoch: number) => { await act(async () => { root.render(<Harness epoch={epoch} />); }); await flush(); };
    if (scenario === 'offline') vi.useFakeTimers();
    try {
      await render(1);
      if (['abort', 'read error', 'noAccount', 'noWorkspace', 'emptyAfter'].includes(scenario)) {
        expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
        expect(mocks.replaceGameUrl).not.toHaveBeenCalled();
        expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
        expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(scenario === 'emptyAfter' ? 1 : 0);
        return;
      }
      if (scenario === 'reauthGuest') {
        account = 'second';
        await render(2);
      }
      if (scenario === 'early') await render(2);
      if (rejectRead) {
        await act(async () => { rejectRead(new Error('unavailable')); });
        if (scenario === 'guest') account = 'second';
        if (scenario !== 'early') await render(2);
        await flush();
      }
      if (scenario === 'offline') {
        await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
        expect(reads).toBe(3);
        expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
      }
      if (['early', 'after', 'mode'].includes(scenario)) {
        expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autoSend: false }));
      } else expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
      expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(1);
      if (scenario === 'silent') expect(mocks.readHostedAccountSummary.mock.calls.every(args => args[1] === false)).toBe(true);
    } finally { vi.useRealTimers(); }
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
      .mockResolvedValue({ state: 'signed-in', activeWorkspace: { id: 'workspace' }, userId: 'studio-u1', appUserId: 'app-user-1' });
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
    const harness = { setLoaded: (_value: boolean) => {} };

    function Harness() {
      const [loaded, setLoaded] = useState(false);
      harness.setLoaded = setLoaded;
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
        markModelPicked: vi.fn(),
        onChatIdChange: vi.fn(),
        applyPendingHandoff,
      });
      return null;
    }

    await act(async () => { root.render(<Harness />); });
    await flush(4);
    // Flip agentsLoaded to true while readHostedAccountSummary is still pending
    await act(async () => { harness.setLoaded(true); });
    await flush(4);
    // Now resolve account summary
    await act(async () => {
      resolveAccount({ state: 'signed-in', activeWorkspace: { id: 'workspace' }, userId: 'studio-u1', appUserId: 'app-user-1' });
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
      return Promise.resolve({ state: 'signed-in', activeWorkspace: { id: 'workspace' }, userId: 'studio-u2', appUserId: 'app-user-2' });
    });
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: true });
    mocks.deleteLandingHomeHandoff.mockResolvedValue(undefined);

    const applyPendingHandoff = vi.fn();
    const harness = { bumpEpoch: () => {} };

    function Harness() {
      const [epoch, setEpoch] = useState(1);
      harness.bumpEpoch = () => setEpoch(e => e + 1);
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
        markModelPicked: vi.fn(),
        onChatIdChange: vi.fn(),
        applyPendingHandoff,
      });
      return null;
    }

    await act(async () => { root.render(<Harness />); });
    await flush(4);
    // Account epoch updates while first readHostedAccountSummary is still in flight
    await act(async () => { harness.bumpEpoch(); });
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
        markModelPicked: vi.fn(),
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

  it('auto-sends an originating-tab guest handoff while the signed-in workspace stays unchanged', async () => {
    const file = new File(['guest-bytes'], 'guest.png', { type: 'image/png' });
    const record = {
      id: 'h-guest-same-workspace',
      ownerKind: 'guest' as const,
      ownerAccountId: null,
      rolloutAutoSend: true,
      prompt: '游客草稿仅在原工作区自动发送',
      mode: 'website' as const,
      media: {},
      files: [file],
    };
    mocks.currentHref = 'https://open-design.ai/studio/agent?home_handoff=h-guest-same-workspace&auto_send=1';
    safeSessionStorage()?.setItem(LANDING_HOME_HANDOFF_POINTER_KEY, JSON.stringify({
      id: record.id,
      createdAt: Date.now(),
    }));
    mocks.readHostedAccountSummary.mockResolvedValue({
      state: 'signed-in',
      userId: 'studio-u1',
      appUserId: 'app-user-1',
      activeWorkspace: { id: 'workspace-a' },
    });
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: true });
    mocks.uploadSuperAgentFile.mockResolvedValue({ id: 'att-guest', kind: 'file', title: 'guest.png' });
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
        markModelPicked: vi.fn(),
        onChatIdChange: vi.fn(),
        applyPendingHandoff,
      });
      return null;
    }

    await act(async () => { root.render(<Harness />); });
    await flush(12);

    expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(1);
    expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledTimes(1);
    const dispatched = mocks.holdSuperAgentHandoff.mock.calls[0]?.[0] as SuperAgentHandoffPayload;
    expect(dispatched.autoSend).toBe(true);
    expect(dispatched.attachments).toEqual([{ id: 'att-guest', kind: 'file', title: 'guest.png' }]);
    expect(applyPendingHandoff).toHaveBeenCalledTimes(1);
  });

  it('aborts an in-flight guest handoff when the signed-in workspace changes during upload', async () => {
    const file = new File(['guest-secret'], 'secret.png', { type: 'image/png' });
    const record = {
      id: 'h-guest-workspace-switch',
      ownerKind: 'guest' as const,
      ownerAccountId: null,
      rolloutAutoSend: true,
      prompt: '切换工作区后不能自动发送',
      mode: 'website' as const,
      media: {},
      files: [file],
    };
    mocks.currentHref = 'https://open-design.ai/studio/agent?home_handoff=h-guest-workspace-switch&auto_send=1';
    safeSessionStorage()?.setItem(LANDING_HOME_HANDOFF_POINTER_KEY, JSON.stringify({
      id: record.id,
      createdAt: Date.now(),
    }));
    mocks.readHostedAccountSummary
      .mockResolvedValueOnce({
        state: 'signed-in',
        userId: 'studio-u1',
        appUserId: 'app-user-1',
        activeWorkspace: { id: 'workspace-a' },
      })
      .mockResolvedValueOnce({
        state: 'signed-in',
        userId: 'studio-u1',
        appUserId: 'app-user-1',
        activeWorkspace: { id: 'workspace-b' },
      });
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: true });
    mocks.uploadSuperAgentFile.mockResolvedValue({ id: 'att-secret', kind: 'file', title: 'secret.png' });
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
        markModelPicked: vi.fn(),
        onChatIdChange: vi.fn(),
        applyPendingHandoff,
      });
      return null;
    }

    await act(async () => { root.render(<Harness />); });
    await flush(12);

    expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(1);
    expect(mocks.deleteLandingHomeHandoff).toHaveBeenCalledWith(record.id);
    expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
    expect(applyPendingHandoff).not.toHaveBeenCalled();
  });

  it.each(['guest', 'authenticated'] as const)(
    'rejects an in-flight %s upload after the account epoch changes',
    async ownerKind => {
      const record = {
        id: `h-${ownerKind}-epoch-switch`,
        ownerKind,
        ownerAccountId: ownerKind === 'authenticated' ? 'app-user-1' : null,
        rolloutAutoSend: true,
        prompt: '账号或工作区变化后不能发送旧上传',
        mode: 'website' as const,
        media: {},
        files: [new File(['secret'], 'secret.png', { type: 'image/png' })],
      };
      mocks.currentHref = `https://open-design.ai/studio/agent?home_handoff=${record.id}&auto_send=1`;
      if (ownerKind === 'guest') {
        safeSessionStorage()?.setItem(LANDING_HOME_HANDOFF_POINTER_KEY, JSON.stringify({
          id: record.id,
          createdAt: Date.now(),
        }));
      }
      let resolveUpload!: (value: unknown) => void;
      mocks.uploadSuperAgentFile.mockImplementationOnce(() => new Promise(resolve => {
        resolveUpload = resolve;
      }));
      mocks.readHostedAccountSummary.mockResolvedValue({
        state: 'signed-in',
        userId: 'studio-u1',
        appUserId: 'app-user-1',
        activeWorkspace: { id: 'workspace-a' },
      });
      mocks.readLandingHomeHandoff.mockResolvedValue(record);
      mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: true });
      mocks.deleteLandingHomeHandoff.mockResolvedValue(undefined);

      const controls: HandoffHarnessControls = {
        setEpoch: () => {},
        setAgentsLoaded: () => {},
      };
      const applyPendingHandoff = vi.fn();
      await act(async () => {
        root.render(<HandoffHarness controls={controls} applyPendingHandoff={applyPendingHandoff} />);
      });
      await flush(8);
      expect(resolveUpload).toBeTypeOf('function');

      await act(async () => { controls.setEpoch(2); });
      await flush(4);
      await act(async () => {
        resolveUpload({ id: 'att-stale', kind: 'file', title: 'secret.png' });
      });
      await flush(8);

      expect(mocks.deleteLandingHomeHandoff).toHaveBeenCalledWith(record.id);
      expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
      expect(applyPendingHandoff).not.toHaveBeenCalled();
    },
  );

  it('preserves the draft after an inconclusive post-upload account read and only prefills on retry', async () => {
    const record = {
      id: 'h-inconclusive-account-read',
      ownerKind: 'authenticated' as const,
      ownerAccountId: 'app-user-1',
      rolloutAutoSend: true,
      prompt: '账号复核暂时失败时保留草稿',
      mode: 'website' as const,
      media: {},
      files: [new File(['retry'], 'retry.png', { type: 'image/png' })],
    };
    mocks.currentHref = `https://open-design.ai/studio/agent?home_handoff=${record.id}&auto_send=1`;
    let rejectSecondRead!: (reason: Error) => void;
    let accountReads = 0;
    const account = {
      state: 'signed-in',
      userId: 'studio-u1',
      appUserId: 'app-user-1',
      activeWorkspace: { id: 'workspace-a' },
    };
    mocks.readHostedAccountSummary.mockImplementation(() => {
      accountReads += 1;
      if (accountReads === 1) return Promise.resolve(account);
      if (accountReads === 2) {
        return new Promise((_, reject) => { rejectSecondRead = reject; });
      }
      return Promise.resolve(account);
    });
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff
      .mockResolvedValueOnce({ status: 'claimed', record, canAutoSend: true })
      .mockResolvedValueOnce({ status: 'claimed', record, canAutoSend: false });
    mocks.uploadSuperAgentFile.mockResolvedValue({ id: 'att-retry', kind: 'file', title: 'retry.png' });
    mocks.deleteLandingHomeHandoff.mockResolvedValue(undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const controls: HandoffHarnessControls = {
      setEpoch: () => {},
      setAgentsLoaded: () => {},
    };
    const applyPendingHandoff = vi.fn();
    await act(async () => {
      root.render(<HandoffHarness controls={controls} applyPendingHandoff={applyPendingHandoff} />);
    });
    await flush(8);
    expect(rejectSecondRead).toBeTypeOf('function');
    expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(1);

    await act(async () => { rejectSecondRead(new Error('account summary unavailable')); });
    await flush(8);

    expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
    expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
    expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(1);

    await act(async () => { controls.setEpoch(2); });
    await flush(12);

    expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(1);
    expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledTimes(1);
    const dispatched = mocks.holdSuperAgentHandoff.mock.calls[0]?.[0] as SuperAgentHandoffPayload;
    expect(dispatched.autoSend).toBe(false);
    expect(mocks.deleteLandingHomeHandoff).toHaveBeenCalledTimes(1);
    expect(applyPendingHandoff).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('prefills the URL fallback prompt when another tab consumes the draft before claiming', async () => {
    const record = {
      id: 'h-claim-missing',
      ownerKind: 'unknown' as const,
      ownerAccountId: null,
      rolloutAutoSend: true,
      prompt: '',
      mode: 'website' as const,
      media: {},
      files: [],
    };
    mocks.currentHref = 'https://open-design.ai/studio/agent?home_handoff=h-claim-missing&prompt=fallback+prompt';
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'missing' });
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
        markModelPicked: vi.fn(),
        onChatIdChange: vi.fn(),
        applyPendingHandoff,
      });
      return null;
    }

    await act(async () => { root.render(<Harness />); });
    await flush(10);

    expect(mocks.deleteLandingHomeHandoff).toHaveBeenCalledWith(record.id);
    expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledTimes(1);
    const fallback = mocks.holdSuperAgentHandoff.mock.calls[0]?.[0] as SuperAgentHandoffPayload;
    expect(fallback.prompt).toBe('fallback prompt');
    expect(fallback.autoSend).toBe(false);
    expect(applyPendingHandoff).toHaveBeenCalledTimes(1);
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
      state: 'signed-in', activeWorkspace: { id: 'workspace' },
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
        markModelPicked: vi.fn(),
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
