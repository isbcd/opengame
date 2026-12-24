// @vitest-environment happy-dom
import { apiUrl } from '../../../shared/api-paths';
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalAgent } from '../../../shared/local-agents';
import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import { safeSessionStorage } from '../utils/safeStorage';
import type { AgentSelection } from './ConversationStream';
import { LANDING_HOME_HANDOFF_POINTER_KEY } from './landingHomeHandoff';
import { LandingHarness, flush, type HandoffHarnessControls } from './landingHandoff.testHarness';
import { buildAutoSendTurnPayload, landingCommit, type LandingEntry } from './optimisticHandoff';
import { landingSubmissionGuard, useLandingHomeHandoff } from './useLandingHomeHandoff';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  cloud: true,
  notice: vi.fn(),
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
vi.mock('../motion/superAgentHandoff', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../motion/superAgentHandoff')>();
  return {
    ...actual,
    holdSuperAgentHandoff: (payload: SuperAgentHandoffPayload) => mocks.holdSuperAgentHandoff(payload),
  };
});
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
    readLandingHomeHandoff: (...args: unknown[]) => mocks.readLandingHomeHandoff(...args),
    claimLandingHomeHandoff: (...args: unknown[]) => mocks.claimLandingHomeHandoff(...args),
    deleteLandingHomeHandoff: (id: string) => mocks.deleteLandingHomeHandoff(id),
  };
});

function HandoffHarness(props: Omit<Parameters<typeof LandingHarness>[0], 'onNotice'>) {
  return <LandingHarness {...props} onNotice={mocks.notice} />;
}

describe('useLandingHomeHandoff', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    vi.clearAllMocks();
    mocks.holdSuperAgentHandoff.mockImplementation((entry: LandingEntry) => {
      if (!entry.autoSend) entry[landingCommit]?.(false);
    });
    safeSessionStorage()?.clear();
    mocks.currentHref = 'https://open-design.ai/studio/agent?home_handoff=h-model-1&auto_send=1&prompt=fallback+prompt';
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    mocks.cloud = true;
  });

  it.each(['quota', 'readback', 'retyped'])('warns once per failed save and retries the same editor value after %s', async scenario => {
    const id = 'h-model-1';
    const record = { id, ownerKind: 'authenticated', ownerAccountId: 'first', prompt: 'original', files: [], media: {} };
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: false });
    mocks.readHostedAccountSummary.mockResolvedValue({ state: 'signed-in', userId: 'studio-user', appUserId: 'first', activeWorkspace: { id: 'space' } });
    const controls = {} as HandoffHarnessControls;
    await act(async () => root.render(<HandoffHarness controls={controls} applyPendingHandoff={vi.fn()} />));
    await flush();
    const storage = safeSessionStorage()!;
    const key = 'om:studio:landing-draft:v1';
    const edit = { requestId: id, prompt: 'new content', attachments: [], busy: false, occupied: true };
    if (scenario === 'retyped') controls.onEdit?.({ ...edit, prompt: '', occupied: false });
    vi.stubGlobal('sessionStorage', { getItem: () => '{}', setItem: () => {
      if (scenario !== 'readback') throw new Error('full');
    } });
    controls.onEdit?.(edit);
    controls.onEdit?.(edit);
    expect(mocks.notice).toHaveBeenCalledExactlyOnceWith('Your prompt was not saved. Copy it before leaving this page.');
    vi.stubGlobal('sessionStorage', storage);
    controls.onEdit?.(edit);
    expect(JSON.parse(storage.getItem(key)!).payload.prompt).toBe(edit.prompt);
    vi.stubGlobal('sessionStorage', null);
    controls.onEdit?.({ ...edit, prompt: 'next' });
    expect(mocks.notice).toHaveBeenCalledTimes(2);
  });

  it.each(['other', null, 'first'])('checks the account of an unrecognized record with owner %s', async ownerAccountId => {
    const record = { id: 'h-model-1', ownerKind: 'unknown', ownerAccountId, prompt: 'original',
      files: [new File(['a'], 'a.txt')], media: {}, rolloutAutoSend: true };
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: true });
    mocks.readHostedAccountSummary.mockResolvedValue({ state: 'signed-in', userId: 'studio-user', appUserId: 'first', activeWorkspace: { id: 'space' } });
    mocks.uploadSuperAgentFile.mockResolvedValue({ id: 'a', kind: 'file', title: 'a.txt' });
    await act(async () => root.render(<HandoffHarness controls={{} as HandoffHarnessControls} applyPendingHandoff={vi.fn()} />));
    await flush();
    if (ownerAccountId === 'first') {
      expect(mocks.readHostedAccountSummary).toHaveBeenCalled();
      expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autoSend: false, prompt: 'original' }));
    } else {
      expect(mocks.uploadSuperAgentFile).not.toHaveBeenCalled();
      expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
      expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
      expect(mocks.notice).toHaveBeenCalledExactlyOnceWith('Switch back to the original account and workspace to retrieve your prompt.');
    }
  });

  it('keeps edits and retries only the missing upload when reopening a partial draft', async () => {
    const id = 'h-model-1';
    const record = { id, ownerKind: 'authenticated', ownerAccountId: 'first', prompt: 'original',
      files: [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')], media: {} };
    const first = { id: 'a', kind: 'file', title: 'a.txt' };
    const next = { id: 'b', kind: 'file', title: 'b.txt' };
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: false, uploads: [first, null] });
    mocks.readHostedAccountSummary.mockResolvedValue({ state: 'signed-in', userId: 'studio-user', appUserId: 'first', activeWorkspace: { id: 'space' } });
    mocks.uploadSuperAgentFile.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(next);
    const controls = {} as HandoffHarnessControls;
    const mount = async (key: number) => {
      await act(async () => root.render(<HandoffHarness key={key} controls={controls} applyPendingHandoff={vi.fn()} />));
      await flush();
    };
    await mount(1);
    controls.onEdit?.({ requestId: id, prompt: 'updated', attachments: [first], busy: false, occupied: true });
    await mount(2);
    expect(mocks.uploadSuperAgentFile.mock.calls).toEqual([[record.files[1]], [record.files[1]]]);
    expect(mocks.holdSuperAgentHandoff).toHaveBeenLastCalledWith(expect.objectContaining({
      autoSend: false, prompt: 'updated', attachments: [first, next],
    }));
  });

  it.each([
    ['editor', 'restored', 'ok'], ['missing', 'failed', 'not_found'], ['expired', 'expired', 'expired'],
    ['first snapshot', 'failed', 'save_failed'],
    ['owner', 'failed', 'owner_mismatch'], ['conflict', 'conflict', 'kept_existing'], ['storage', 'failed', 'save_failed'],
    ['claim read', 'failed', 'read_failed'], ['claim', 'failed', 'save_failed'], ['read', 'failed', 'read_failed'], ['guest', 'failed', 'read_failed'],
    ['upload', 'failed', 'unknown'], ['other', '', ''], ['consumed', '', ''], ['other owner', '', ''], ['legacy', '', ''],
  ])('reports the terminal state once without personal data for %s', async (scenario, result, reason_code) => {
    vi.useFakeTimers();
    const send = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', send);
    const id = crypto.randomUUID();
    const rollout = { flowId: 'landing-prompt-to-studio', operationRef: crypto.randomUUID(), variant: 'new',
      reason: 'included', revision: '00013', autoSend: false };
    const record = { id, files: scenario === 'upload' ? [new File(['file'], 'secret.txt')] : [],
      media: {}, ownerKind: scenario === 'guest' ? 'guest' : 'authenticated', ownerAccountId: 'private-account',
      prompt: 'private-text', createdAt: Date.now(), rolloutAutoSend: false };
    mocks.currentHref = 'https://example.test/studio/agent?home_handoff=' + id;
    safeSessionStorage()?.setItem(LANDING_HOME_HANDOFF_POINTER_KEY, JSON.stringify({ id, createdAt: Date.now() }));
    mocks.readLandingHomeHandoff.mockImplementation(async (_, observe) => {
      if (scenario === 'missing') return null;
      if (scenario === 'read') return 'unavailable';
      observe?.(scenario === 'legacy' ? undefined : rollout, scenario === 'other owner' ? 'another-tab' : undefined);
      return scenario === 'expired' ? 'expired' : record;
    });
    mocks.readHostedAccountSummary.mockResolvedValue(scenario === 'guest' ? { state: 'unavailable' } :
      { state: 'signed-in', userId: 'studio-user', appUserId: scenario.endsWith('owner') ? 'other' : 'private-account', activeWorkspace: { id: 'private-space' } });
    mocks.claimLandingHomeHandoff.mockResolvedValue({ record, canAutoSend: false, writeFailed: scenario === 'claim',
      status: scenario === 'other' ? 'claimed-by-other' : scenario === 'consumed' ? 'missing' :
        scenario.startsWith('claim') ? 'unavailable' :
        scenario === 'guest' ? 'unverified-guest' : 'claimed' });
    mocks.uploadSuperAgentFile.mockRejectedValue(new Error('offline'));
    if (scenario === 'storage') vi.stubGlobal('sessionStorage', null);
    const controls = {} as HandoffHarnessControls;
    const edit = (prompt: string) => controls.onEdit?.({ requestId: id, prompt, occupied: true, busy: false, attachments: [] });
    if (scenario === 'conflict') mocks.readLandingHomeHandoff.mockImplementationOnce(async (_, observe) => {
      observe?.(rollout);
      edit('keep');
      return record;
    });
    await act(async () => root.render(<HandoffHarness controls={controls} applyPendingHandoff={vi.fn()} />));
    await flush();
    if (scenario === 'editor') expect(send).not.toHaveBeenCalled();
    if (scenario === 'first snapshot') {
      const storage = safeSessionStorage()!;
      const key = 'om:studio:landing-draft:v1';
      expect(JSON.parse(storage.getItem(key)!).payload.prompt).toBe(record.prompt);
      expect(send).not.toHaveBeenCalled();
      expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autoSend: false }));
      vi.stubGlobal('sessionStorage', null);
      edit('changed');
      expect(mocks.notice).toHaveBeenCalledExactlyOnceWith('Your prompt was not saved. Copy it before leaving this page.');
      expect(send).toHaveBeenCalledTimes(1);
      vi.stubGlobal('sessionStorage', storage);
      edit('changed');
      expect(JSON.parse(storage.getItem(key)!).payload.prompt).toBe('changed');
    }
    edit(record.prompt);
    edit(record.prompt);
    await act(async () => controls.setEpoch(2));
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await flush();
    expect(send).toHaveBeenCalledTimes(result ? 1 : 0);
    if (!result) return;
    const [path, options] = send.mock.calls[0];
    expect(path).toBe(apiUrl('flows/terminal'));
    expect(options).toMatchObject({ method: 'POST', keepalive: true, credentials: 'omit', referrerPolicy: 'no-referrer' });
    const empty = scenario === 'missing' || scenario === 'read';
    expect(JSON.parse(options.body)).toEqual({ flow_id: rollout.flowId, operation_ref: empty ? null : rollout.operationRef,
      variant: empty ? null : 'new', revision: empty ? null : rollout.revision, reason: empty ? null : rollout.reason,
      result, reason_code, auto_send: 'skipped' });
    expect(JSON.stringify(options)).not.toMatch(/private|secret|h-model|home_handoff/);
  });

  it.each(['handoff', 'pointer', 'prompt'])('keeps Studio drafts private in mounted Game for %s', async entry => {
    vi.stubGlobal('__OD_MOUNTED_PRODUCT__', 'opengame');
    vi.resetModules();
    try {
      const { useLandingHomeHandoff: useGameHandoff } = await import('./useLandingHomeHandoff');
      const id = 'h-model-1';
      const pointer = JSON.stringify({ id, createdAt: Date.now() });
      safeSessionStorage()?.setItem(LANDING_HOME_HANDOFF_POINTER_KEY, pointer);
      if (entry !== 'handoff') mocks.currentHref = 'https://example.test/agent' + (entry === 'prompt' ? '?prompt=legacy' : '');
      const href = mocks.currentHref;
      const record = { id, ownerKind: 'guest', rolloutAutoSend: true, prompt: 'private', files: [new File(['a'], 'a.txt')] };
      mocks.readLandingHomeHandoff.mockResolvedValue(record);
      mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'unavailable' });
      mocks.readHostedAccountSummary.mockResolvedValue({ state: 'unavailable', consoleUrl: '' });
      const applyPendingHandoff = vi.fn();
      const onChatIdChange = vi.fn();
      function Game() {
        const [selection, setSelection] = useState<AgentSelection>({ engine: 'pilot', model: 'default', reasoning: 'default' });
        useGameHandoff({ active: true, agents: [], agentsLoaded: true, chatId: null, cloudGuest: false,
          cloudAccountEpoch: 1, selection, setSelection, markModelPicked: vi.fn(), routedChatIdRef: useRef(null),
          onChatIdChange, applyPendingHandoff });
        return null;
      }
      await act(async () => { root.render(<Game />); });
      await flush();
      expect(mocks.readLandingHomeHandoff).not.toHaveBeenCalled();
      expect(mocks.claimLandingHomeHandoff).not.toHaveBeenCalled();
      expect(mocks.uploadSuperAgentFile).not.toHaveBeenCalled();
      expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
      expect(safeSessionStorage()?.getItem(LANDING_HOME_HANDOFF_POINTER_KEY)).toBe(pointer);
      expect(onChatIdChange).not.toHaveBeenCalled();
      if (entry === 'prompt') {
        expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: 'legacy', autoSend: false }));
      } else {
        expect(mocks.currentHref).toBe(href);
        expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
        expect(applyPendingHandoff).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it.each(['occupied', 'manual pick', 'late conflict', 'explicit', 'no source workspace', 'wrong source workspace', 'queued account', 'queued workspace', 'queued pending', 'queued expired', 'queued url', 'pointer', 'local', 'upload pending', 'upload mismatch', 'model pending', 'model mismatch'])('dispatches once after model selection and upload for %s', async scenario => {
    mocks.cloud = scenario !== 'local';
    if (scenario === 'pointer') {
      mocks.currentHref = 'https://example.test/studio/agent';
      safeSessionStorage()?.setItem(LANDING_HOME_HANDOFF_POINTER_KEY, JSON.stringify({ id: 'h-model-1', createdAt: Date.now() }));
    }
    const file = new File(['img-bytes'], 'card.png', { type: 'image/png' });
    const record = {
      id: 'h-model-1',
      createdAt: Date.now(),
      ownerKind: 'authenticated' as const,
      ownerAccountId: 'app-user-1',
      ownerWorkspaceId: scenario === 'no source workspace' ? undefined : scenario === 'wrong source workspace' ? 'old' : 'workspace',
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
      const signedIn = { state: 'signed-in', userId: 'studio-internal-id', activeWorkspace: { id: 'workspace' }, appUserId: 'app-user-1' };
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
          { id: 'doubao-seedance-2-5-260628', label: 'Seedance 2.5' },
        ],
      } as unknown as LocalAgent,
    ];

    const applyPendingHandoff = vi.fn();
    const onChatIdChange = vi.fn();
    const markModelPicked = vi.fn();
    const onExpired = vi.fn();
    const harness = { latestModel: '', pick: () => {} };
    if (scenario === 'manual pick' || scenario === 'late conflict') mocks.holdSuperAgentHandoff.mockImplementationOnce(() => {});

    function Harness({ epoch = 1 }) {
      const [selection, setSelection] = useState<AgentSelection>({
        engine: 'pilot',
        model: 'default',
        reasoning: 'default',
      });
      harness.latestModel = selection.model;
      harness.pick = () => setSelection(prev => ({ ...prev, model: 'chosen' }));
      const routedChatIdRef = useRef<string | null>(null);
      const landing = useLandingHomeHandoff({
        active: true,
        agents,
        agentsLoaded: true,
        chatId: null,
        cloudGuest: false,
        onExpired, onNotice: mocks.notice,
        cloudAccountEpoch: epoch,
        selection,
        routedChatIdRef,
        setSelection,
        markModelPicked,
        onChatIdChange,
        applyPendingHandoff,
      });
      if (scenario === 'occupied') {
        landing.onEditor({ prompt: 'mine', attachments: [], busy: false, occupied: true });
      }
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    await flush(12);

    if (scenario === 'occupied') {
      expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
      expect(harness.latestModel).toBe('default');
      expect(markModelPicked).not.toHaveBeenCalled();
      return;
    }
    if (scenario === 'manual pick' || scenario === 'late conflict') {
      const entry = mocks.holdSuperAgentHandoff.mock.calls[0][0] as LandingEntry;
      const manual = scenario === 'manual pick';
      if (manual) await act(async () => harness.pick());
      expect(entry[landingCommit]!(!manual)).toBe(manual);
      await flush();
      expect(harness.latestModel).toBe(manual ? 'chosen' : 'default');
      expect(markModelPicked).not.toHaveBeenCalled();
      return;
    }
    if (scenario === 'wrong source workspace') {
      expect(mocks.claimLandingHomeHandoff).not.toHaveBeenCalled();
      expect(mocks.uploadSuperAgentFile).not.toHaveBeenCalled();
      expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
      expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
      expect(mocks.notice).toHaveBeenCalledWith('Switch back to the original account and workspace to retrieve your prompt.');
      return;
    }
    if (pending || mismatch) {
      expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
      expect(applyPendingHandoff).not.toHaveBeenCalled();
      expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
      if (mismatch) return;
      expect(mocks.replaceGameUrl).not.toHaveBeenCalled();
      mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: false });
      await act(async () => { root.render(<Harness epoch={2} />); });
      await flush();
      expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autoSend: false }));
      return;
    }
    expect(mocks.claimLandingHomeHandoff).toHaveBeenCalledTimes(1);
    expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(1);
    expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledTimes(1);
    const dispatched = mocks.holdSuperAgentHandoff.mock.calls[0]?.[0] as SuperAgentHandoffPayload;
    expect(dispatched.autoSend).toBe(scenario === 'explicit' || scenario.startsWith('queued'));
    if (dispatched.autoSend) {
      const href = mocks.currentHref;
      if (scenario === 'queued expired') vi.spyOn(Date, 'now').mockReturnValue(record.createdAt + 900_000);
      if (scenario === 'queued url') mocks.currentHref += '&moved=1';
      const guard = landingSubmissionGuard({ ...dispatched });
      expect(guard).toBeDefined();
      if (scenario.startsWith('queued')) {
        if (scenario === 'queued pending') mocks.readHostedAccountSummary.mockRejectedValueOnce(new Error('unavailable'));
        else mocks.readHostedAccountSummary.mockResolvedValueOnce({ state: 'signed-in',
          userId: 'studio-internal-id', appUserId: scenario === 'queued account' ? 'other' : 'app-user-1',
          activeWorkspace: { id: scenario === 'queued workspace' ? 'other' : 'workspace' } });
      }
      expect(harness.latestModel).toBe('default');
      expect(markModelPicked).not.toHaveBeenCalled();
      await act(async () => { expect(await guard!()).toBe(scenario === 'explicit'); });
      expect(guard!.model()).toBe(scenario === 'explicit' ? record.model : undefined);
      expect(harness.latestModel).toBe(scenario === 'explicit' ? record.model : 'default');
      expect(await guard!()).toBe(false);
      expect(onExpired).toHaveBeenCalledTimes(scenario === 'queued expired' ? 1 : 0);
      vi.restoreAllMocks();
      if (scenario === 'queued url') {
        mocks.currentHref = href;
        await act(async () => { root.render(<Harness epoch={2} />); });
        await flush();
        expect(mocks.holdSuperAgentHandoff).toHaveBeenLastCalledWith(expect.objectContaining({ autoSend: false }));
        expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(1);
        return;
      }
      if (scenario === 'queued pending') {
        expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
        return;
      }
    }
    if (!scenario.startsWith('queued')) {
      expect(harness.latestModel).toBe(record.model);
      expect(markModelPicked).toHaveBeenCalledTimes(1);
    }
    expect(dispatched.prompt).toBe(record.prompt);
    expect(dispatched.mode).toBe('media');
    expect(dispatched.contextTags).toContainEqual({
      kind: 'param',
      label: 'doubao-seedance-2-5-260628',
      source: 'explicit',
      optionKey: 'videoModelId',
    });
    expect(dispatched.attachments).toEqual([{ id: 'att-1', kind: 'file', title: 'card.png' }]);
    if (scenario === 'queued account' || scenario === 'queued workspace') expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
    else expect(mocks.deleteLandingHomeHandoff).toHaveBeenCalledWith('h-model-1');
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
    await act(async () => { root.render(<Harness />); });
    expect(mocks.readLandingHomeHandoff).not.toHaveBeenCalled();
    expect(safeSessionStorage()?.getItem(LANDING_HOME_HANDOFF_POINTER_KEY)).toContain('old');
    if (scenario === 'remix') expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
    else expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: 'legacy', autoSend: false }));
  });

  it.each(['early', 'after', 'silent', 'guest', 'workspace', 'mode', 'offline', 'emptyAfter', 'noAccount', 'noWorkspace', 'reauthGuest', 'abort', 'read error', 'catalog', 'other engine', 'ambiguous', 'prefix', 'stale url', 'model expired'])('protects the claimed owner on %s recovery', async scenario => {
    const id = 'h-model-1';
    safeSessionStorage()?.setItem(LANDING_HOME_HANDOFF_POINTER_KEY, JSON.stringify({ id, createdAt: Date.now() }));
    if (scenario === 'mode') mocks.currentHref = 'https://example.test/agent?mode=game';
    const record = { id, ownerKind: scenario === 'prefix' ? 'authenticated' : 'guest', ownerAccountId: scenario === 'prefix' ? 'first' : null,
      ownerWorkspaceId: scenario === 'prefix' ? 'original' : undefined, rolloutAutoSend: true,
      prompt: 'original', files: [new File(['a'], 'a.txt')], media: {}, model: 'wanted' };
    if (scenario === 'stale url') mocks.currentHref = 'https://example.test/agent?home_handoff=missing';
    const onExpired = vi.fn();
    const start = Date.now();
    Object.assign(record, { createdAt: start });
    let account = 'first', workspace = 'original', reads = 0, claims = 0;
    let rejectRead!: (error: Error) => void;
    mocks.readHostedAccountSummary.mockImplementation(async () => {
      reads++;
      if (reads === 3 && scenario === 'model expired') vi.spyOn(Date, 'now').mockReturnValue(start + 900_000);
      if (reads === 2 && scenario === 'reauthGuest') return { state: 'reauth-required' };
      if (scenario === 'noAccount') return { state: 'signed-in', activeWorkspace: { id: workspace } };
      if (scenario === 'noWorkspace' || (scenario === 'emptyAfter' && reads >= 2)) return { state: 'signed-in', userId: 'studio-user', appUserId: account };
      if (scenario === 'offline' && reads >= 2) throw new Error('unavailable');
      if (reads === 3 && ['early', 'after', 'guest'].includes(scenario)) {
        return new Promise((_, reject) => { rejectRead = reject; });
      }
      return { state: 'signed-in', userId: 'studio-user', appUserId: account, activeWorkspace: { id: workspace } };
    });
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockImplementation(async () => ({ status: 'claimed', record, canAutoSend: ++claims === 1 }));
    if (scenario === 'stale url') mocks.readLandingHomeHandoff.mockResolvedValue(null);
    if (scenario === 'abort') mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'unavailable' });
    if (scenario === 'read error') mocks.readLandingHomeHandoff.mockResolvedValue('unavailable');
    mocks.uploadSuperAgentFile.mockImplementation(async () => {
      if (scenario === 'workspace') workspace = 'another';
      if (scenario === 'silent') account = 'second';
      return { id: 'file', kind: 'file', title: 'a.txt' };
    });
    const models = scenario === 'ambiguous' ? ['one/wanted', 'two:wanted'] : [scenario === 'prefix' ? 'one/wanted' : 'wanted'];
    const agents = [{ id: scenario === 'other engine' ? 'other' : 'pilot',
      models: models.map(id => ({ id, label: id })) }] as LocalAgent[];
    function Harness({ epoch }: { epoch: number }) {
      const [selection, setSelection] = useState<AgentSelection>({ engine: 'pilot', model: 'default', reasoning: 'default' });
      useLandingHomeHandoff({ active: true, onExpired, agents, agentsLoaded: scenario !== 'catalog' || epoch > 1, chatId: null, cloudGuest: false, cloudAccountEpoch: epoch,
        selection, setSelection, markModelPicked: vi.fn(), routedChatIdRef: useRef(null), onChatIdChange: vi.fn(), applyPendingHandoff: vi.fn() });
      return null;
    }
    const render = async (epoch: number) => { await act(async () => { root.render(<Harness epoch={epoch} />); }); await flush(); };
    if (scenario === 'offline') vi.useFakeTimers();
    try {
      await render(1);
      expect(onExpired).toHaveBeenCalledTimes(scenario === 'model expired' ? 1 : 0);
      if (scenario === 'catalog') {
        expect(mocks.claimLandingHomeHandoff).toHaveBeenCalledWith(id, expect.any(String),
          { userId: 'studio-user', appUserId: 'first', workspaceId: 'original' }, true);
      }
      if (scenario === 'catalog' || scenario === 'stale url') {
        account = 'second';
        await render(2);
        expect(mocks.uploadSuperAgentFile).not.toHaveBeenCalled();
        expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
        if (scenario === 'stale url') expect(mocks.readLandingHomeHandoff).toHaveBeenCalledTimes(1);
        return;
      }
      if (scenario === 'prefix') {
        expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autoSend: true }));
        return;
      }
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
        await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
        await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
        expect(reads).toBe(3);
        expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
      }
      if (['early', 'after', 'mode', 'other engine', 'ambiguous'].includes(scenario)) {
        expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autoSend: false }));
      } else expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
      expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(1);
      if (scenario === 'silent') expect(mocks.readHostedAccountSummary.mock.calls.every(args => args[1] === false)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it.each(['prefill', 'queued', 'submitted'])('keeps late input during %s without clearing the user draft', async phase => {
    const record = { id: 'h-model-1', ownerKind: 'authenticated', ownerAccountId: 'first', prompt: 'incoming', ownerWorkspaceId: 'space',
      media: {}, files: [], rolloutAutoSend: phase !== 'prefill' };
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: true });
    mocks.readHostedAccountSummary.mockResolvedValue({ state: 'signed-in', userId: 'studio-user', appUserId: 'first', activeWorkspace: { id: 'space' } });
    mocks.holdSuperAgentHandoff.mockImplementationOnce(() => {});
    const controls = {} as HandoffHarnessControls;
    await act(async () => root.render(<HandoffHarness controls={controls} applyPendingHandoff={vi.fn()} />));
    await flush();
    const entry = mocks.holdSuperAgentHandoff.mock.calls[0][0] as LandingEntry;
    if (phase === 'queued') {
      controls.onEdit?.({ prompt: '', attachments: [], occupied: false, busy: false, hasLandingInput: () => true });
      expect(await landingSubmissionGuard(entry)!()).toBe(false);
    } else {
      if (phase === 'submitted') expect(await landingSubmissionGuard(entry)!()).toBe(true);
      expect(entry[landingCommit]!(true)).toBe(false);
    }
    expect(mocks.deleteLandingHomeHandoff).toHaveBeenCalledTimes(phase === 'submitted' ? 1 : 0);
    expect(mocks.notice).toHaveBeenCalledTimes(phase === 'submitted' ? 0 : 1);
    expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledTimes(1);
  });

  it.each(['text', 'file', 'reference', 'upload', 'account', 'model', 'queue', 'closed', 'fallback', 'legacy'])(
    'preserves user work at the landing boundary for %s', async scenario => {
      const id = 'conflict';
      const controls = {} as HandoffHarnessControls;
      const record = { id, ownerKind: 'authenticated', ownerAccountId: 'first', createdAt: Date.now(), ownerWorkspaceId: 'space',
        prompt: 'incoming', files: [], media: {}, rolloutAutoSend: scenario !== 'closed', model: scenario === 'model' ? 'waiting' : undefined };
      mocks.currentHref = 'https://example.test/agent?' + (scenario === 'legacy' ? 'prompt=legacy' : 'home_handoff=conflict&prompt=backup');
      const owner = { state: 'signed-in', userId: 'studio-user', appUserId: 'first', activeWorkspace: { id: 'space' } };
      const edit = () => controls.onEdit?.({ prompt: scenario === 'text' ? '   ' : '',
        attachments: scenario === 'file' ? [{ id: 'a', kind: 'file', title: 'file' }] : [],
        busy: scenario === 'upload', occupied: scenario !== 'upload' });
      mocks.readLandingHomeHandoff.mockImplementation(async () => {
        if (!['queue', 'account', 'model'].includes(scenario)) edit();
        return scenario === 'fallback' ? null : record;
      });
      mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: true });
      mocks.readHostedAccountSummary.mockImplementation(async () => {
        if (scenario === 'account') edit();
        return owner;
      });
      await act(async () => { root.render(<HandoffHarness controls={controls} initialAgentsLoaded={scenario !== 'model'} applyPendingHandoff={vi.fn()} />); });
      await flush();
      if (scenario === 'model') {
        edit();
        await act(async () => { controls.setAgentsLoaded(true); });
        await flush();
      }
      if (scenario === 'legacy') {
        expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: 'legacy', autoSend: false }));
        expect(mocks.notice).not.toHaveBeenCalled();
        return;
      }
      if (scenario === 'queue') {
        const payload = mocks.holdSuperAgentHandoff.mock.calls[0][0];
        edit();
        expect(await landingSubmissionGuard(payload)!()).toBe(false);
      } else expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
      expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
      expect(mocks.notice).toHaveBeenCalledExactlyOnceWith('Your content was kept. The homepage prompt was not added. You can resubmit it from the homepage.');
      expect(mocks.currentHref).not.toContain('home_handoff');
    },
  );

  it('explains a missing landing draft without touching a normal visit', async () => {
    mocks.currentHref = 'https://example.test/agent?home_handoff=missing';
    mocks.readLandingHomeHandoff.mockResolvedValue(null);
    await act(async () => { root.render(<HandoffHarness controls={{} as HandoffHarnessControls} applyPendingHandoff={vi.fn()} />); });
    await flush();
    expect(mocks.notice).toHaveBeenCalledExactlyOnceWith('Your prompt was not found. Paste it here or resubmit it from the homepage.');
  });

  it.each(['prefill', 'edited', 'retyped', 'cleared', 'sent', 'queued', 'sending', 'confirmed', 'different user',
    'different workspace', 'logout', 'unknown', 'disabled', 'corrupt', 'reload before claim', 'legacy'])(
    'restores only a verified, unsent manual draft on %s', async scenario => {
      const id = 'restore';
      const prompt = '  '+ '中'.repeat(7990) + '\n😀&%+  ';
      const auto = ['queued', 'sending', 'confirmed', 'disabled', 'corrupt', 'reload before claim'].includes(scenario);
      const record = { id, createdAt: Date.now(), ownerKind: 'authenticated', ownerAccountId: 'first', ownerWorkspaceId: 'space',
        rolloutAutoSend: auto, prompt, files: [], media: {} };
      const account = { state: 'signed-in', userId: 'studio-user', appUserId: 'first', activeWorkspace: { id: 'space' } };
      const storage = safeSessionStorage()!;
      const key = 'om:studio:landing-draft:v1';
      mocks.currentHref = 'https://example.test/agent?home_handoff=restore';
      mocks.readLandingHomeHandoff.mockResolvedValue(record);
      mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: true });
      mocks.readHostedAccountSummary.mockResolvedValue(account);
      if (scenario === 'disabled') vi.stubGlobal('sessionStorage', null);
      if (scenario === 'corrupt') vi.stubGlobal('sessionStorage', { setItem: vi.fn(), getItem: () => 'not the draft', removeItem: vi.fn() });
      if (scenario === 'reload before claim') vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ type: 'reload' } as PerformanceNavigationTiming]);
      const controls = {} as HandoffHarnessControls;
      const render = async (key: number) => {
        await act(async () => { root.render(<HandoffHarness key={key} controls={controls} applyPendingHandoff={vi.fn()} />); });
        await flush();
      };
      await render(1);
      const payload = mocks.holdSuperAgentHandoff.mock.calls[0]?.[0];
      if (scenario === 'disabled' || scenario === 'corrupt') {
        expect(payload).toMatchObject({ prompt, autoSend: false });
        expect(mocks.notice).toHaveBeenCalledWith('Your prompt was not saved. Copy it before leaving this page.');
        expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
        expect(mocks.currentHref).toContain('home_handoff');
        return;
      }
      expect(payload).toMatchObject({ prompt, autoSend: auto && scenario !== 'reload before claim' });
      expect(JSON.parse(storage.getItem(key) ?? 'null')).toMatchObject({ payload: { prompt, autoSend: false } });
      if (scenario === 'sending' || scenario === 'confirmed') expect(await landingSubmissionGuard(payload)!()).toBe(true);
      if (scenario === 'confirmed' || scenario === 'sent') await controls.onSent?.(id);
      if (scenario === 'retyped') controls.onEdit?.({ requestId: id, prompt: '', attachments: [], busy: false, occupied: false });
      if (['edited', 'retyped', 'cleared'].includes(scenario)) controls.onEdit?.({ requestId: id, prompt: scenario !== 'cleared' ? ' edited ' : '',
        attachments: [], busy: false, occupied: scenario === 'edited' });
      if (scenario === 'different user') mocks.readHostedAccountSummary.mockResolvedValue({ ...account, appUserId: 'other' });
      if (scenario === 'different workspace') mocks.readHostedAccountSummary.mockResolvedValue({ ...account, activeWorkspace: { id: 'other' } });
      if (scenario === 'logout') mocks.readHostedAccountSummary.mockResolvedValue({ state: 'signed-out' });
      if (scenario === 'unknown') mocks.readHostedAccountSummary.mockResolvedValue({ state: 'unavailable' });
      if (scenario === 'legacy') mocks.currentHref += '?prompt=legacy';
      if (scenario === 'queued') mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: false });
      mocks.holdSuperAgentHandoff.mockClear();
      await render(2);
      if (scenario === 'legacy') expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: 'legacy' }));
      else if (['cleared', 'sent', 'confirmed', 'different user', 'different workspace', 'logout', 'unknown'].includes(scenario)) {
        expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
        expect(storage.getItem(key) !== null).toBe(scenario === 'unknown');
      } else expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        prompt: ['edited', 'retyped'].includes(scenario) ? ' edited ' : prompt, autoSend: false,
      }));
    },
  );

  it.each(['partialLate', 'partialLateSpace', 'partialUser', 'partialSpace'])('keeps the original files on %s', async scenario => {
    const id = 'h-model-1';
    const record = { id, ownerKind: 'authenticated', ownerAccountId: 'original', createdAt: Date.now(),
      prompt: 'private', files: [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')], media: {} };
    const owner = { state: 'signed-in', userId: 'studio-user', appUserId: 'original', activeWorkspace: { id: 'space' } };
    const changed = scenario.endsWith('Space') ? { ...owner, activeWorkspace: { id: 'other' } } : { ...owner, appUserId: 'other' };
    const late = scenario.startsWith('partialLate');
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: false });
    if (late) mocks.readHostedAccountSummary.mockResolvedValueOnce(owner).mockResolvedValueOnce(owner);
    else if (scenario === 'partialSpace') mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'mismatch' });
    mocks.readHostedAccountSummary.mockResolvedValue(changed);
    if (late) mocks.uploadSuperAgentFile.mockResolvedValueOnce({ id: 'a', kind: 'file', title: 'a.txt' }).mockRejectedValueOnce(new Error('offline'));
    await act(async () => { root.render(<HandoffHarness controls={{} as HandoffHarnessControls} applyPendingHandoff={vi.fn()} />); });
    await flush();
    expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
    expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
    expect(mocks.notice).toHaveBeenCalledExactlyOnceWith('Switch back to the original account and workspace to retrieve your prompt.');
    expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(late ? 2 : 0);
  });

  it('only consumes a partial upload after manual success and ignores late tabs for that draft alone', async () => {
    const id = 'partial-manual';
    const url = 'https://example.test/agent?home_handoff=';
    mocks.currentHref = url + id;
    const record = { id, createdAt: Date.now(), ownerKind: 'authenticated', ownerAccountId: 'first',
      prompt: 'original', files: [new File(['a'], 'first'), new File(['b'], 'second')], media: {} };
    const uploaded = { id: 'done', kind: 'file', title: 'first' };
    const send = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', send);
    const rollout = { flowId: 'landing-prompt-to-studio', operationRef: crypto.randomUUID(),
      variant: 'new', reason: 'full', revision: '1', autoSend: false };
    mocks.readLandingHomeHandoff.mockImplementation(async (_, observe) => { observe(rollout); return record; });
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: false, uploads: [uploaded, null] });
    mocks.readHostedAccountSummary.mockResolvedValue({ state: 'signed-in', userId: 'studio-user', appUserId: 'first', activeWorkspace: { id: 'space' } });
    mocks.uploadSuperAgentFile.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    const controls = {} as HandoffHarnessControls;
    const mount = async (key: number) => {
      await act(async () => root.render(<HandoffHarness key={key} controls={controls} applyPendingHandoff={vi.fn()} />));
      await flush();
    };
    await mount(1);
    await mount(2);
    expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledTimes(2);
    expect(mocks.holdSuperAgentHandoff).toHaveBeenLastCalledWith(expect.objectContaining({
      autoSend: false, prompt: 'original', attachments: [uploaded],
    }));
    expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.parse(send.mock.calls[0][1].body)).toMatchObject({ reason_code: 'unknown', operation_ref: rollout.operationRef });
    await controls.onSent?.(id);
    expect(mocks.deleteLandingHomeHandoff).toHaveBeenCalledExactlyOnceWith(id);
    safeSessionStorage()?.clear();
    mocks.readLandingHomeHandoff.mockResolvedValue(null);
    mocks.currentHref = url + id;
    await mount(3);
    expect(send).toHaveBeenCalledTimes(1);
    mocks.currentHref = url + 'never-existed';
    await mount(4);
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.parse(send.mock.calls[1][1].body)).toMatchObject({ reason_code: 'not_found', operation_ref: null });
  });

  it.each(['retry', 'manual', 'landing regression edits', 'cleared', 'full tray'])('keeps only pending file work on %s', async scenario => {
    const id = 'h-model-1';
    const record = { id, createdAt: Date.now(), ownerKind: 'authenticated', ownerAccountId: 'first', rolloutAutoSend: true,
      prompt: 'original', files: [new File(['a'], 'first'), new File(['b'], 'second')], media: {} };
    const uploaded = { id: 'done', kind: 'file', title: 'second' };
    const retried = { id: 'retry', kind: 'file', title: 'first' };
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: false, uploads: [null, uploaded] });
    mocks.readHostedAccountSummary.mockResolvedValue({ state: 'signed-in', userId: 'studio-user', appUserId: 'first', activeWorkspace: { id: 'space' } });
    if (scenario !== 'retry') mocks.uploadSuperAgentFile.mockRejectedValueOnce(new Error('retry'));
    else mocks.uploadSuperAgentFile.mockResolvedValue(retried);
    const controls = {} as HandoffHarnessControls;
    await act(async () => { root.render(<HandoffHarness controls={controls} applyPendingHandoff={vi.fn()} />); });
    await flush();
    if (scenario === 'landing regression edits' || scenario === 'cleared' || scenario === 'full tray') {
      const added = { id: 'new', kind: 'file' as const, title: 'third' };
      const prompt = scenario === 'cleared' ? '' : 'edited';
      const attachments = scenario === 'full tray' ? Array.from({ length: 30 }, (_, i) => ({ ...added, id: String(i) }))
        : scenario === 'cleared' ? [] : [added];
      controls.onEdit?.({ requestId: id, prompt, attachments, busy: false, occupied: !!prompt });
      mocks.uploadSuperAgentFile.mockResolvedValueOnce(retried);
      await act(async () => { root.render(<HandoffHarness key="reload" controls={controls} applyPendingHandoff={vi.fn()} />); });
      await flush();
      expect(mocks.holdSuperAgentHandoff.mock.lastCall?.[0]).toMatchObject({
        prompt, attachments: [...attachments, retried], autoSend: false,
      });
      return;
    }
    expect(mocks.uploadSuperAgentFile).toHaveBeenCalledExactlyOnceWith(record.files[0]);
    expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      autoSend: false, attachments: scenario === 'manual' ? [uploaded] : [retried, uploaded],
    }));
    if (scenario === 'manual') {
      await controls.onSent?.('unrelated');
      expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
      await controls.onSent?.(id);
      await controls.onSent?.(id);
      expect(mocks.deleteLandingHomeHandoff).toHaveBeenCalledExactlyOnceWith(id);
      expect(mocks.currentHref).not.toContain('home_handoff');
    }
  });

  it.each(['text', 'files', 'other tab', 'reload', 'popup'])('explains a blocked guest transfer once for %s', async scenario => {
    const id = 'h-model-1';
    if (scenario !== 'other tab') safeSessionStorage()?.setItem(LANDING_HOME_HANDOFF_POINTER_KEY, JSON.stringify({ id, createdAt: Date.now() }));
    if (scenario === 'popup') vi.stubGlobal('opener', {});
    try {
      mocks.readLandingHomeHandoff.mockResolvedValue({ id, ownerKind: 'guest', prompt: 'private', rolloutAutoSend: true,
        files: scenario === 'text' ? [] : [new File(['secret'], 'private.txt')] });
      mocks.readHostedAccountSummary.mockResolvedValue({ state: 'signed-in', userId: 'studio-user', appUserId: 'later', activeWorkspace: { id: 'space' } });
      if (scenario === 'text' || scenario === 'files') mocks.readHostedAccountSummary.mockRejectedValueOnce(new Error('offline'));
      mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'unverified-guest' });
      const controls = {} as HandoffHarnessControls;
      await act(async () => { root.render(<HandoffHarness controls={controls} applyPendingHandoff={vi.fn()} />); });
      await flush();
      await act(async () => { controls.setEpoch(2); });
      await flush();
      const otherTab = scenario === 'other tab' || scenario === 'popup';
      expect(mocks.notice).toHaveBeenCalledExactlyOnceWith(otherTab ? 'Your prompt could not be transferred. Resubmit it from the homepage.'
        : 'We could not verify your account. Return to the homepage in this tab and resubmit. Add any attachments again.');
      expect(mocks.claimLandingHomeHandoff).toHaveBeenCalledTimes(otherTab ? 0 : 1);
      expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
      expect(mocks.uploadSuperAgentFile).not.toHaveBeenCalled();
      expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it.each(['partial same', 'partial switch', 'failed same', 'failed switch', 'upload failure', 'cold login'])(
    'requires a continuous guest login before prefilling on %s', async scenario => {
      const id = 'h-model-1';
      safeSessionStorage()?.setItem(LANDING_HOME_HANDOFF_POINTER_KEY, JSON.stringify({ id, createdAt: Date.now() }));
      const record = { id, createdAt: Date.now(), ownerKind: 'guest', ownerAccountId: null, rolloutAutoSend: true,
        prompt: 'original', files: [new File(['a'], 'a.txt')], media: {} };
      mocks.readLandingHomeHandoff.mockResolvedValue(record);
      mocks.claimLandingHomeHandoff.mockImplementation(async (_id, _tab, _owner, bindOnly) =>
        bindOnly ? { status: 'bound' } : { status: 'claimed', record, canAutoSend: true });
      const account = { state: 'signed-in', userId: 'studio-user', appUserId: 'first', activeWorkspace: { id: 'original' } };
      if (scenario.startsWith('failed')) mocks.readHostedAccountSummary.mockRejectedValueOnce(new Error('offline'));
      if (scenario.startsWith('partial')) mocks.readHostedAccountSummary.mockResolvedValueOnce({ ...account, activeWorkspace: null });
      if (scenario === 'cold login') mocks.readHostedAccountSummary.mockResolvedValueOnce({ state: 'signed-out' });
      mocks.readHostedAccountSummary.mockResolvedValue(scenario.endsWith('switch') ? { ...account, appUserId: 'other' } : account);
      if (scenario === 'upload failure') mocks.uploadSuperAgentFile.mockRejectedValueOnce(new Error('retry'));
      else mocks.uploadSuperAgentFile.mockResolvedValue({ id: 'file', kind: 'file', title: 'a.txt' });
      function Harness({ epoch }: { epoch: number }) {
        const [selection, setSelection] = useState<AgentSelection>({ engine: 'pilot', model: 'default', reasoning: 'default' });
        useLandingHomeHandoff({ active: true, agents: [], agentsLoaded: true, chatId: null, cloudGuest: false,
          cloudAccountEpoch: epoch, selection, setSelection, markModelPicked: vi.fn(), routedChatIdRef: useRef(null),
          onChatIdChange: vi.fn(), applyPendingHandoff: vi.fn() });
        return null;
      }
      const render = async (epoch: number) => { await act(async () => { root.render(<Harness epoch={epoch} />); }); await flush(); };
      await render(1);
      if (scenario === 'upload failure') {
        expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
        expect(mocks.replaceGameUrl).not.toHaveBeenCalled();
        expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autoSend: false }));
        return;
      }
      expect(mocks.uploadSuperAgentFile).not.toHaveBeenCalled();
      expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
      if (scenario.startsWith('partial')) {
        expect(mocks.claimLandingHomeHandoff).toHaveBeenCalledWith(id, expect.any(String),
          expect.objectContaining({ appUserId: 'first' }), true);
      }
      await render(2);
      if (scenario.startsWith('failed') || scenario.endsWith('switch')) {
        expect(mocks.uploadSuperAgentFile).not.toHaveBeenCalled();
        expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
        if (scenario.startsWith('failed')) expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
        return;
      }
      expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(1);
      expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autoSend: false }));
    },
  );

  it('does not stall when agentsLoaded becomes true while readHostedAccountSummary is in flight', async () => {
    const record = {
      id: 'h-slow-agents',
      ownerKind: 'authenticated' as const,
      ownerAccountId: 'app-user-1', ownerWorkspaceId: 'workspace',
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
      ownerAccountId: 'app-user-2', ownerWorkspaceId: 'workspace',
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

  it('only prefills an originating-tab guest handoff even when the claim and rollout allow sending', async () => {
    const file = new File(['guest-bytes'], 'guest.png', { type: 'image/png' });
    const record = {
      id: 'h-guest-same-workspace',
      ownerKind: 'guest' as const,
      ownerAccountId: null,
      rolloutAutoSend: true,
      prompt: '游客草稿仅在原工作区预填',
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
    expect(dispatched.autoSend).toBe(false);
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
    expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
    expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
    expect(applyPendingHandoff).not.toHaveBeenCalled();
  });

  it.each(['guest', 'authenticated'] as const)(
    'prefills an in-flight %s upload after a same-owner account refresh',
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
      expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ autoSend: false }));
      expect(applyPendingHandoff).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves the draft after an inconclusive post-upload account read and dispatches on retry', async () => {
    const record = {
      id: 'h-inconclusive-account-read',
      ownerKind: 'authenticated' as const,
      ownerAccountId: 'app-user-1', ownerWorkspaceId: 'workspace-a',
      rolloutAutoSend: true,
      prompt: '账号复核暂时失败时保留草稿',
      mode: 'website' as const,
      media: {},
      files: [new File(['retry'], 'retry.png', { type: 'image/png' })],
    };
    mocks.currentHref = `https://open-design.ai/studio/agent?home_handoff=${record.id}&auto_send=1`;
    let rejectSecondRead!: (reason: Error) => void;
    let resolveThirdRead!: (value: unknown) => void;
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
      if (accountReads === 3) {
        return new Promise(resolve => { resolveThirdRead = resolve; });
      }
      return Promise.resolve(account);
    });
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: true });
    mocks.uploadSuperAgentFile.mockResolvedValue({ id: 'att-retry', kind: 'file', title: 'retry.png' });
    mocks.deleteLandingHomeHandoff.mockResolvedValue(undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const controls: HandoffHarnessControls = {
      setEpoch: () => {},
      setAgentsLoaded: () => {},
    };
    const applyPendingHandoff = vi.fn();
    await act(async () => {
      root.render(
        <HandoffHarness
          controls={controls}
          applyPendingHandoff={applyPendingHandoff}
          initialAgentsLoaded={false}
        />,
      );
    });
    await flush(8);
    expect(rejectSecondRead).toBeTypeOf('function');

    await act(async () => { controls.setAgentsLoaded(true); });
    await flush(4);
    await act(async () => { rejectSecondRead(new Error('account summary unavailable')); });
    await flush(8);

    expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
    expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
    expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(1);

    await act(async () => { resolveThirdRead(account); });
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
      ownerKind: 'authenticated' as const,
      ownerAccountId: 'first',
      rolloutAutoSend: true,
      prompt: '',
      mode: 'website' as const,
      media: {},
      files: [],
    };
    mocks.currentHref = 'https://open-design.ai/studio/agent?home_handoff=h-claim-missing&prompt=fallback+prompt';
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.readHostedAccountSummary.mockResolvedValue({ state: 'signed-in', userId: 'studio-user', appUserId: 'first', activeWorkspace: { id: 'space' } });
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'missing' });
    mocks.deleteLandingHomeHandoff.mockResolvedValue(undefined);

    const applyPendingHandoff = vi.fn();
    await act(async () => {
      root.render(<HandoffHarness controls={{} as HandoffHarnessControls} applyPendingHandoff={applyPendingHandoff} />);
    });
    await flush(10);

    expect(mocks.deleteLandingHomeHandoff).not.toHaveBeenCalled();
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
      ownerAccountId: 'app-user-1', ownerWorkspaceId: 'workspace',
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
  it('auto-sends media models like seedance-2-5 via the media catalog without requiring a text agent model match', async () => {
    const record = {
      id: 'h-media-seedance',
      createdAt: Date.now(),
      ownerKind: 'authenticated' as const,
      ownerAccountId: 'app-user-1', ownerWorkspaceId: 'workspace-a',
      rolloutAutoSend: true,
      prompt: '生成一段雪地电影镜头',
      mode: 'media' as const,
      model: 'doubao-seedance-2-5-260628',
      media: { ratio: '16:9', duration: '10s' },
      files: [],
    };
    mocks.currentHref = 'https://open-design.ai/studio/agent?home_handoff=h-media-seedance&auto_send=1';
    mocks.readHostedAccountSummary.mockResolvedValue({
      state: 'signed-in',
      userId: 'studio-u1',
      appUserId: 'app-user-1',
      activeWorkspace: { id: 'workspace-a' },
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
    expect(dispatched.autoSend).toBe(true);
    expect(dispatched.mode).toBe('media');
    expect(dispatched.hiddenInstructions).toContain('doubao-seedance-2-5-260628');
    expect(applyPendingHandoff).toHaveBeenCalledTimes(1);
  });

  it.each(['read', 'claim', 'upload'])('reports expiry without submitting a stale handoff during %s', async stage => {
    const onExpired = vi.fn();
    const file = new File(['slow'], 'slow.png', { type: 'image/png' });
    const record = {
      id: 'h-expire-during-upload',
      createdAt: Date.now() - 16 * 60 * 1000,
      ownerKind: 'authenticated' as const,
      ownerAccountId: 'app-user-1', ownerWorkspaceId: 'workspace-a',
      rolloutAutoSend: true,
      prompt: '上传太久已过期不能再发',
      mode: 'website' as const,
      media: {},
      files: [file],
    };
    mocks.currentHref = 'https://open-design.ai/studio/agent?home_handoff=h-expire-during-upload&auto_send=1';
    mocks.readHostedAccountSummary.mockResolvedValue({
      state: 'signed-in',
      userId: 'studio-u1',
      appUserId: 'app-user-1',
      activeWorkspace: { id: 'workspace-a' },
    });
    mocks.readLandingHomeHandoff.mockResolvedValue(stage === 'read' ? 'expired' : record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: stage === 'claim' ? 'expired' : 'claimed', record, canAutoSend: true });
    mocks.uploadSuperAgentFile.mockResolvedValue({ id: 'att-slow', kind: 'file', title: 'slow.png' });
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
        onExpired,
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

    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(mocks.uploadSuperAgentFile).toHaveBeenCalledTimes(stage === 'upload' ? 1 : 0);
    // Reads and claims remove expired records transactionally. Only an upload needs separate cleanup.
    expect(mocks.deleteLandingHomeHandoff).toHaveBeenCalledTimes(stage === 'upload' ? 1 : 0);
    expect(mocks.holdSuperAgentHandoff).not.toHaveBeenCalled();
    expect(applyPendingHandoff).not.toHaveBeenCalled();
  });

  it('resolves provider-prefixed runtime models and carries the full ID on auto-send', async () => {
    const record = {
      id: 'h-provider-prefixed-model',
      createdAt: Date.now(),
      ownerKind: 'authenticated' as const,
      ownerAccountId: 'app-user-1', ownerWorkspaceId: 'workspace-a',
      rolloutAutoSend: true,
      prompt: 'Build a landing page with the selected cloud model',
      mode: 'website' as const,
      model: 'gpt-6.3-astra',
      media: {},
      files: [],
    };
    mocks.currentHref = 'https://open-design.ai/studio/agent?home_handoff=h-provider-prefixed-model&auto_send=1';
    mocks.readHostedAccountSummary.mockResolvedValue({
      state: 'signed-in',
      userId: 'studio-u1',
      appUserId: 'app-user-1',
      activeWorkspace: { id: 'workspace-a' },
    });
    mocks.readLandingHomeHandoff.mockResolvedValue(record);
    mocks.claimLandingHomeHandoff.mockResolvedValue({ status: 'claimed', record, canAutoSend: true });
    mocks.deleteLandingHomeHandoff.mockResolvedValue(undefined);

    const agents: LocalAgent[] = [
      {
        id: 'pilot',
        name: 'Cloud',
        installed: true,
        models: [
          { id: 'default', label: 'Default' },
          { id: 'vela/gpt-6.3-astra', label: 'GPT-6.3 Astra' },
        ],
      } as unknown as LocalAgent,
    ];

    const applyPendingHandoff = vi.fn();
    const markModelPicked = vi.fn();
    const harness = { selection: { engine: 'pilot', model: 'default', reasoning: 'default' } as AgentSelection };

    function Harness() {
      const [selection, setSelection] = useState<AgentSelection>({
        engine: 'pilot',
        model: 'default',
        reasoning: 'default',
      });
      harness.selection = selection;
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
        markModelPicked,
        onChatIdChange: vi.fn(),
        applyPendingHandoff,
      });
      return null;
    }

    await act(async () => { root.render(<Harness />); });
    await flush(12);

    expect(markModelPicked).not.toHaveBeenCalled();
    expect(mocks.holdSuperAgentHandoff).toHaveBeenCalledTimes(1);
    const dispatched = mocks.holdSuperAgentHandoff.mock.calls[0]?.[0] as SuperAgentHandoffPayload;
    expect(dispatched.autoSend).toBe(true);
    const guard = landingSubmissionGuard(dispatched)!;
    await act(async () => { expect(await guard()).toBe(true); });
    expect(markModelPicked).toHaveBeenCalledTimes(1);
    expect(harness.selection.model).toBe('vela/gpt-6.3-astra');
    const { turn } = buildAutoSendTurnPayload({
      payload: dispatched,
      handoffAttachments: dispatched.attachments ?? [],
      reuse: null,
      selection: harness.selection,
      turnModel: guard.model()!,
      permissionMode: 'auto',
    });
    expect(turn.model).toBe('vela/gpt-6.3-astra');
    expect(applyPendingHandoff).toHaveBeenCalledTimes(1);
  });
});
