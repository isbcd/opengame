// @vitest-environment happy-dom
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalAgent } from '../../../shared/local-agents';
import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import type { AgentSelection } from './ConversationStream';
import { LANDING_HOME_HANDOFF_POINTER_KEY } from './landingHomeHandoff';
import { useLandingHomeHandoff } from './useLandingHomeHandoff';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const rollout = {
  flowId: 'landing-prompt-to-studio', operationRef: '01234567-89ab-4cde-8012-3456789abcde',
  variant: 'new', reason: 'bucket', revision: '12', autoSend: true,
};

const mocks = vi.hoisted(() => ({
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
  getCachedCloudDisklessMode: () => true,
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
    sessionStorage.removeItem(LANDING_HOME_HANDOFF_POINTER_KEY);
  });

  it.each([
    ['explicit opt-in', rollout, true],
    ['pointer only', rollout, false],
    ['no rollout', undefined, false],
    ['missing flag', { ...rollout, autoSend: undefined }, false],
    ['disabled', { ...rollout, autoSend: false }, false],
    ['string flag', { ...rollout, autoSend: 'true' }, false],
    ['invalid revision', { ...rollout, revision: 1 }, false],
    ['missing reason', { ...rollout, reason: undefined }, false],
    ['malformed reference', { ...rollout, operationRef: 'bad' }, false],
  ] as const)('dispatches once after model selection and upload with %s', async (scenario, decision, enabled) => {
    if (scenario === 'pointer only') {
      mocks.currentHref = 'https://example.test/studio/agent';
      sessionStorage.setItem(LANDING_HOME_HANDOFF_POINTER_KEY, JSON.stringify({ id: 'h-model-1', createdAt: Date.now() }));
    }
    const file = new File(['img-bytes'], 'card.png', { type: 'image/png' });
    const record = {
      rollout: decision,
      id: 'h-model-1',
      ownerKind: 'authenticated' as const,
      ownerAccountId: 'app-user-1',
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

    function Harness() {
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
        cloudAccountEpoch: 1,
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

    expect(latestModel).toBe('gpt-6.3-astra');
    expect(mocks.claimLandingHomeHandoff).toHaveBeenCalledTimes(1);
    expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(1);
    expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledTimes(1);
    const dispatched = mocks.holdSuperAgentHandoff.mock.calls[0]?.[0] as SuperAgentHandoffPayload;
    expect(dispatched.autoSend).toBe(enabled);
    expect(dispatched.prompt).toBe('给我生成一个圣诞节礼物卡片');
    expect(dispatched.attachments).toEqual([{ id: 'att-1', kind: 'file', title: 'card.png' }]);
    expect(mocks.deleteLandingHomeHandoff).toHaveBeenCalledWith('h-model-1');
    expect(applyPendingHandoff).toHaveBeenCalledTimes(1);
  });

  it.each(['legacy decision', 'start timeout', 'disabled flow'])('ignores stale pointers after %s', async () => {
    sessionStorage.setItem(LANDING_HOME_HANDOFF_POINTER_KEY, JSON.stringify({ id: 'old', createdAt: Date.now() }));
    mocks.currentHref = 'https://example.test/studio/agent?prompt=legacy&auto_send=1';
    mocks.readLandingHomeHandoff.mockResolvedValue({ id: 'old', rollout, prompt: 'other' });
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
      rollout,
      id: 'h-slow-agents',
      ownerKind: 'authenticated' as const,
      ownerAccountId: 'app-user-1',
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
      rollout,
      id: 'h-pending-acct',
      ownerKind: 'authenticated' as const,
      ownerAccountId: 'app-user-2',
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
});
