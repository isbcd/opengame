import { act } from 'react';
import type { Root } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { apiUrl } from '../../../../shared/api-paths';
import { SUPER_AGENT_API, type SuperAgentChat } from '../../../../shared/super-agent';
import { readStorage, writeStorage } from '../../gameHostBoundary/storage';
import { I18nProvider } from '../../i18n/I18n';
import { queueSuperAgentHandoff } from '../../motion/superAgentHandoff';
import { setPrivateSwrIdentity } from '../../motion/swrCache';
import * as trackingV2 from '../../motion/trackingV2';
import { notifyRuntimesChanged } from '../../motion/useAgentRuntimes';
import { setCachedCloudDisklessMode, setCloudAuthHint } from '../../utils/cloudRuntime';
import { clearSuperAgentCache } from '../superAgentClient';
import { SuperAgentWorkspace } from '../SuperAgentWorkspace';

export function registerWorkspacePromptTests(
  current: () => { root: Root; container: HTMLDivElement },
  { sampleChat, flush, getComposerEditor, typeInComposer }: {
    sampleChat: SuperAgentChat;
    flush: () => Promise<void>;
    getComposerEditor: () => HTMLElement;
    typeInComposer: (editor: HTMLElement, text: string) => Promise<void>;
  },
) {
  async function renderCloudModelPicker(storedModel: string | undefined, options: {
    failRead?: boolean;
    chat?: SuperAgentChat;
    onTurn?: (body: unknown) => void;
    gameMode?: boolean;
    requestedMode?: 'website' | 'research' | 'audio';
    directoryGate?: Promise<void>;
    directoryState?: 'failed' | 'offline' | 'empty' | 'local';
    homeVisit?: number;
    createFailure?: () => Promise<Response> | undefined;
    onCreate?: (body: unknown) => void;
    runtimesAfterChat?: boolean;
    preview?: () => boolean;
    extraModel?: { id: string; label: string };
  } = {}) {
    const shell = Object.assign(document.createElement('meta'), { name: 'openmotion-runtime', content: 'cloud-diskless' });
    document.head.append(shell);
    onTestFinished(() => shell.remove());
    clearSuperAgentCache();
    const agent = (preview = options.preview?.()) => ({
      id: options.directoryState === 'local' ? 'codex' : 'pilot', label: 'Pilot', installed: true, auth: 'signed-in',
      models: [{ id: 'provider/a', label: 'Model A', default: true }, { id: 'provider/b', label: 'Model B' },
        ...(preview ? [] : [{ id: 'provider/c', label: 'Model C' }]), ...(options.extraModel ? [options.extraModel] : [])],
      previewModels: preview ? [{ provider: 'provider', id: 'c', label: 'Model C', minPlan: 'pro' }] : [],
    });
    const saved = vi.fn();
    let preferenceReads = 0;
    const { promise: chatLoaded, resolve: chatServed } = Promise.withResolvers<void>();
    const fallback = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.split('?')[0] === apiUrl('games')) return Response.json({ games: [], counts: {}, total: 0, nextOffset: null });
      if (url.startsWith(apiUrl('settings/agents'))) return Response.json({ agents: [agent()] });
      if (options.onCreate && url === SUPER_AGENT_API + '/chats' && init?.method === 'POST') {
        options.onCreate(JSON.parse(String(init.body)));
        const failure = options.createFailure?.();
        if (failure) return failure;
        return Response.json({ conversation: { ...sampleChat, runtimeId: 'service:pilot', engine: 'pilot', model: 'provider/c',
          state: 'idle', approvals: [], artifacts: [], messages: [], threadId: 'started' }, turnStarted: true });
      }
      if (url.startsWith(apiUrl('agent-runtimes'))) await options.directoryGate;
      if (url.startsWith(apiUrl('agent-runtimes')) && options.directoryState) {
        const state = options.directoryState;
        if (state === 'failed') return Response.json({ error: 'Unavailable' }, { status: 503 });
        const local = state === 'local';
        const id = local ? 'local' : 'service:pilot';
        return Response.json({
          deploymentMode: local ? 'local' : 'cloud', localDirectAvailable: local, defaultRuntimeId: id,
          runtimes: [{ id, kind: local ? 'local-direct' : 'remote-service', name: id,
            status: state === 'offline' ? 'offline' : 'online', runnableAgentIds: [agent().id],
            agents: [{ ...agent(), models: state === 'empty' ? [] : agent().models }] }],
        });
      }
      // Optionally answer the runtime directory only after the routed chat has been applied.
      if (url.startsWith(apiUrl('agent-runtimes')) && options.runtimesAfterChat) {
        await chatLoaded;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (url.startsWith(apiUrl('agent-runtimes'))) return Response.json({
        deploymentMode: 'cloud', localDirectAvailable: false, defaultRuntimeId: 'service:pilot',
        runtimes: [{ id: 'service:pilot', kind: 'remote-service', name: 'Cloud', status: 'online', runnableAgentIds: ['pilot'],
          agents: [agent()] }],
      });
      if (url === `${SUPER_AGENT_API}/preferences`) {
        if (init?.method === 'PATCH') {
          saved(JSON.parse(String(init.body)));
          return Response.json({ preferences: { autoMultimodalGeneration: true, ...JSON.parse(String(init.body)) } });
        }
        preferenceReads += 1;
        if (options.failRead) return Response.json({ error: 'unavailable' }, { status: 503 });
        return Response.json({ preferences: { autoMultimodalGeneration: true, ...(storedModel ? { cloudModel: storedModel } : {}) } });
      }
      if (options.chat && options.onTurn && url === `${SUPER_AGENT_API}/chats/${options.chat.id}/turn`) {
        const body = JSON.parse(String(init?.body));
        options.onTurn(body);
        return Response.json({ conversation: { ...options.chat, model: body.model, threadId: 'started' } });
      }
      if (options.chat && url === `${SUPER_AGENT_API}/chats/${options.chat.id}`) {
        chatServed();
        return Response.json({ conversation: options.chat });
      }
      if (url === apiUrl('settings/account')) return Response.json({ state: 'signed-out' });
      return fallback(input, init);
    };
    await act(async () => current().root.render(<I18nProvider initialLocale="en">
      <SuperAgentWorkspace active homeVisit={options.homeVisit} chatId={options.chat?.id ?? null} requestedMode={options.requestedMode ?? (options.gameMode === false ? undefined : 'game')}
        onChatIdChange={vi.fn()} onOpenDesignProject={vi.fn()} onOpenMotionProject={vi.fn()}
        onOpenAsset={vi.fn()} onOpenBrandKit={vi.fn()} onOpenAgentSettings={vi.fn()} onOpenMcp={vi.fn()} />
    </I18nProvider>));
    const triggerName = () => current().container.querySelector('.om-sa-model-trigger-name')?.textContent;
    return { saved, triggerName, preferenceReads: () => preferenceReads };
  }

  const linkBackupKey = 'om:sa-guest-send-draft';
  const pendingLinkKey = 'om:sa-pending-prompt-link';

  function openPromptLink(model: string) {
    const before = location.href;
    history.replaceState(null, '', '/agent?prompt=Linked%20draft&mode=website&model=' + model + '&auto_send=1&new_session=1&source=landing_home#keep');
    onTestFinished(() => {
      history.replaceState(null, '', before);
      writeStorage('session', linkBackupKey, null);
      writeStorage('session', pendingLinkKey, null);
      setPrivateSwrIdentity(null);
      clearSuperAgentCache();
    });
  }

  it.each([
    ['provider/c', false, 'Model C'],
    ['provider/c', true, 'Model A'],
    ['gpt-6-3-astra', false, 'Model A'],
  ] as const)('checks linked model %s (preview %s) against a delayed directory without saving or submitting', async (model, preview, expected) => {
    openPromptLink(model);
    const gate = Promise.withResolvers<void>();
    const { saved, triggerName } = await renderCloudModelPicker('provider/b', {
      gameMode: false, preview: () => preview, directoryGate: gate.promise,
    });
    await vi.waitFor(() => expect(getComposerEditor().textContent).toBe('Linked draft'));
    expect(location.search).toBe('');
    expect(location.hash).toBe('#keep');
    await act(async () => gate.resolve());
    await vi.waitFor(() => expect(triggerName()).toBe(expected));
    expect(saved).not.toHaveBeenCalled();
    expect(getComposerEditor().textContent).toBe('Linked draft');
    expect(JSON.parse(readStorage('session', linkBackupKey)!)).toMatchObject({
      text: 'Linked draft', modeOptions: { designScenario: 'prototype' },
      promptLink: { model: expected === 'Model C' ? 'provider/c' : 'provider/a' },
    });
    await act(async () => current().container.querySelector<HTMLButtonElement>('.om-sa-model-trigger')!.click());
    const pick = [...document.querySelectorAll<HTMLButtonElement>('.om-sa-model-row [role="option"]')]
      .find(el => el.textContent?.includes('Model B'));
    await act(async () => pick!.click());
    await act(async () => notifyRuntimesChanged());
    await flush();
    expect(triggerName()).toBe('Model B');
    await act(async () => current().container.querySelector<HTMLButtonElement>('.om-sa-new-chat-btn')!.click());
    expect(readStorage('session', linkBackupKey)).toBeNull();
    expect(getComposerEditor().textContent).toBe('');
  });

  it.each(['failed', 'offline', 'empty', 'local'] as const)('retires an unresolved linked model when the directory is %s', async directoryState => {
    openPromptLink('provider/c');
    const create = vi.fn();
    await renderCloudModelPicker(undefined, { gameMode: false, directoryState, onCreate: create });
    await vi.waitFor(() => expect(document.body.textContent).toContain('The selected model isn’t available.'), { timeout: 5000 });
    await vi.waitFor(() => {
      const draft = JSON.parse(readStorage('session', linkBackupKey)!);
      expect(draft.text).toBe('Linked draft');
      expect(draft.promptLink.model).toBeUndefined();
    });
    const send = current().container.querySelector<HTMLButtonElement>('.om-sa-send-btn')!;
    if (directoryState === 'local') expect(send.disabled).toBe(false);
    if (directoryState === 'offline') expect(send.disabled).toBe(true);
    expect(create).not.toHaveBeenCalled();
  });

  it('blocks linked submission while the directory is pending', async () => {
    openPromptLink('provider/c');
    const directory = Promise.withResolvers<void>();
    const create = vi.fn();
    const { triggerName } = await renderCloudModelPicker('provider/b', {
      gameMode: false, directoryGate: directory.promise, onCreate: create,
    });
    await vi.waitFor(() => expect(getComposerEditor().textContent).toBe('Linked draft'));
    const send = current().container.querySelector<HTMLButtonElement>('.om-sa-send-btn')!;
    await act(async () => send.click());
    expect(create).not.toHaveBeenCalled();
    expect(send.disabled).toBe(true);
    expect(getComposerEditor().textContent).toBe('Linked draft');
    await act(async () => directory.resolve());
    await vi.waitFor(() => expect(triggerName()).toBe('Model C'));
    expect(send.disabled).toBe(false);
  });

  it.each([
    ['/agent', 'logout'], ['/agent', 'switch'],
    ['/studio/agent', 'logout'], ['/studio/agent', 'switch'],
  ])('cancels a pending %s link immediately on %s', async (path, action) => {
    openPromptLink('provider/c');
    history.replaceState(null, '', path + '?prompt=Linked%20draft&mode=website&model=provider/c');
    setCachedCloudDisklessMode(true);
    setCloudAuthHint('authenticated');
    onTestFinished(() => { setCloudAuthHint(null); setCachedCloudDisklessMode(null); });
    setPrivateSwrIdentity({ userId: 'first', workspaceId: 'one' });
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const gate = Promise.withResolvers<void>();
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const pending = vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...args) => {
      await gate.promise;
      return digest(...args);
    });
    const create = vi.fn();
    const { triggerName } = await renderCloudModelPicker(undefined, { gameMode: false, onCreate: create });
    await vi.waitFor(() => expect(pending).toHaveBeenCalled());
    expect(location.search).toBe('');
    expect(JSON.parse(readStorage('session', pendingLinkKey)!)).toMatchObject({
      owner: 'first:one', visit: expect.any(String), path,
    });
    await act(async () => {
      setPrivateSwrIdentity(action === 'logout' ? null : { userId: 'second', workspaceId: 'two' });
      if (action === 'logout') setCloudAuthHint('guest');
    });
    expect.soft(location.pathname + location.search).toBe(path);
    await act(async () => {
      gate.resolve();
      await Promise.all(pending.mock.results.map(result => result.value));
    });
    await flush();
    expect.soft(pending).toHaveBeenCalledTimes(1);
    expect.soft(getComposerEditor().textContent).toBe('');
    expect.soft(readStorage('session', linkBackupKey)).toBeNull();
    expect(writes.mock.calls.some(([key, value]) => key === linkBackupKey && value.includes('Linked draft'))).toBe(false);
    expect(triggerName()).not.toBe('Model C');
    expect(create).not.toHaveBeenCalled();
  });

  it.each(['/agent', '/studio/agent'].flatMap(path =>
    ['logout', 'switch'].flatMap(action => ['hash and reload', 'leave and Back'].map(navigation =>
      ({ path, action, navigation }))),
  ))('does not replay a pending $path link after $action during $navigation', async ({ path, action, navigation }) => {
    openPromptLink('provider/c');
    const original = path + '?prompt=Linked%20draft&mode=website&model=provider/c&lang=en';
    history.replaceState(null, '', original);
    setCachedCloudDisklessMode(true);
    setCloudAuthHint('authenticated');
    onTestFinished(() => {
      setCloudAuthHint(null);
      setCachedCloudDisklessMode(null);
    });
    setPrivateSwrIdentity({ userId: 'first', workspaceId: 'one' });
    const gate = Promise.withResolvers<void>();
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const pending = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (...args) => {
      await gate.promise;
      return digest(...args);
    });
    const create = vi.fn();
    const render = () => renderCloudModelPicker('provider/b', { gameMode: false, onCreate: create });
    await render();
    expect(pending).toHaveBeenCalledOnce();
    const back = navigation === 'leave and Back';
    if (back) {
      history.pushState(null, '', path.replace(/agent$/, 'explore'));
      await act(async () => current().root.render(null));
    } else {
      history.replaceState(history.state, '', location.pathname + location.search + '#updated');
    }
    await act(async () => {
      setPrivateSwrIdentity(action === 'switch' ? { userId: 'second', workspaceId: 'two' } : null);
      if (action === 'logout') setCloudAuthHint('guest');
    });
    expect.soft(readStorage('session', pendingLinkKey)).toBeNull();
    if (back) {
      history.back();
      await vi.waitFor(() => expect(location.pathname).toBe(path));
    } else {
      await act(async () => current().root.render(null));
    }
    expect.soft(location.search).toBe('?lang=en');
    expect(location.hash).toBe(back ? '' : '#updated');
    await render();
    await act(async () => {
      gate.resolve();
      await Promise.all(pending.mock.results.map(result => result.value));
    });
    await flush();
    expect.soft(getComposerEditor().textContent).toBe('');
    expect.soft(readStorage('session', linkBackupKey)).toBeNull();
    expect.soft(pending).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();

    // A deliberate new visit, even by the next user, is a fresh claim.
    await act(async () => current().root.render(null));
    history.replaceState(null, '', original);
    await render();
    await vi.waitFor(() => expect(getComposerEditor().textContent).toBe('Linked draft'));
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps a pending linked visit through guest sign-in and binds it to the verified owner', async () => {
    openPromptLink('provider/c');
    setCachedCloudDisklessMode(true);
    setCloudAuthHint('guest');
    onTestFinished(() => { setCloudAuthHint(null); setCachedCloudDisklessMode(null); });
    const gate = Promise.withResolvers<void>();
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const pending = vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (...args) => {
      await gate.promise;
      return digest(...args);
    });
    const { triggerName } = await renderCloudModelPicker('provider/b', { gameMode: false });
    expect(pending).toHaveBeenCalledOnce();
    await act(async () => {
      setPrivateSwrIdentity({ userId: 'first', workspaceId: 'one' });
      setCloudAuthHint('authenticated');
      gate.resolve();
    });
    await vi.waitFor(() => expect(triggerName()).toBe('Model C'));
    expect(getComposerEditor().textContent).toBe('Linked draft');
    expect(JSON.parse(readStorage('session', linkBackupKey)!)).toMatchObject({ promptLink: { owner: 'first:one' } });
  });

  it('ignores a late linked lock after the same owner returns and opens another link', async () => {
    openPromptLink('provider/c');
    const owner = { userId: 'first', workspaceId: 'one' };
    setPrivateSwrIdentity(owner);
    const locks = await import('../promptDraft');
    const gate = Promise.withResolvers<string | null>();
    const acquire = vi.spyOn(locks, 'claimPromptLink').mockReturnValueOnce(gate.promise);
    await renderCloudModelPicker(undefined, { gameMode: false });
    expect(acquire).toHaveBeenCalledOnce();
    await act(async () => {
      setPrivateSwrIdentity(null);
      setPrivateSwrIdentity(owner);
    });
    expect(location.search).toBe('');
    history.replaceState(null, '', '/agent?prompt=Newer&model=provider/b');
    const { triggerName } = await renderCloudModelPicker(undefined, { gameMode: false, homeVisit: 2 });
    await vi.waitFor(() => expect(getComposerEditor().textContent).toBe('Newer'));
    await act(async () => gate.resolve('stale'));
    expect(getComposerEditor().textContent).toBe('Newer');
    expect(triggerName()).toBe('Model B');
    expect(JSON.parse(readStorage('session', linkBackupKey)!)).toMatchObject({ text: 'Newer', promptLink: { model: 'provider/b' } });
  });

  it.each(['text', 'model'])('preserves a manual %s edit during a delayed linked claim', async edit => {
    openPromptLink('provider/c');
    const gate = Promise.withResolvers<void>();
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...args) => {
      await gate.promise;
      return digest(...args);
    });
    const { triggerName } = await renderCloudModelPicker(undefined, { gameMode: false });
    await vi.waitFor(() => expect(triggerName()).toBe('Model A'));
    if (edit === 'text') await typeInComposer(getComposerEditor(), 'My own idea');
    else {
      await act(async () => current().container.querySelector<HTMLButtonElement>('.om-sa-model-trigger')!.click());
      const pick = [...document.querySelectorAll<HTMLButtonElement>('.om-sa-model-row [role="option"]')]
        .find(el => el.textContent?.includes('Model B'));
      await act(async () => pick!.click());
      expect(triggerName()).toBe('Model B');
    }
    await act(async () => gate.resolve());
    await flush();
    if (edit === 'text') expect(getComposerEditor().textContent).toBe('My own idea');
    else {
      expect(getComposerEditor().textContent).toBe('Linked draft');
      expect(triggerName()).toBe('Model B');
    }
  });

  it.each(['/agent', '/studio/agent'].flatMap(path =>
    ['model', 'text', 'mode', 'module'].map(edit => ({ path, edit })),
  ))('keeps a pending $edit edit through reload on $path without changing the link lock', async ({ path, edit }) => {
    openPromptLink('provider/c');
    history.replaceState(null, '', path + location.search);
    const gate = Promise.withResolvers<void>();
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const keys: string[] = [];
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (algorithm, data) => {
      keys.push(new TextDecoder().decode(data));
      await gate.promise;
      return digest(algorithm, data);
    });
    const create = vi.fn();
    const render = (requestedMode?: 'website') => renderCloudModelPicker(undefined, { gameMode: false, onCreate: create, requestedMode });
    const { triggerName } = await render(edit === 'module' ? 'website' : undefined);
    await vi.waitFor(() => expect(triggerName()).toBe('Model A'));
    const initial = JSON.parse(readStorage('session', pendingLinkKey)!);
    const mode = () => current().container.querySelector('.om-sa-stream')?.getAttribute('data-mode');
    if (edit === 'model') {
      await act(async () => current().container.querySelector<HTMLButtonElement>('.om-sa-model-trigger')!.click());
      const option = [...document.querySelectorAll<HTMLButtonElement>('.om-sa-model-row [role="option"]')]
        .find(el => el.textContent?.includes('Model B'));
      await act(async () => option!.click());
      expect(triggerName()).toBe('Model B');
    } else if (edit === 'text') {
      await typeInComposer(getComposerEditor(), 'My own idea');
      expect(getComposerEditor().textContent).toBe('My own idea');
    } else if (edit === 'module') {
      const deck = [...current().container.querySelectorAll<HTMLButtonElement>('.om-sa-design-module-card')]
        .find(el => el.textContent?.trim() === 'Slide deck');
      await act(async () => deck!.click());
      expect(deck?.getAttribute('aria-pressed')).toBe('true');
    } else {
      await act(async () => current().container.querySelector<HTMLButtonElement>('[data-starter="motion"]')!.click());
      expect(mode()).toBe('motion');
    }
    expect.soft(JSON.parse(readStorage('session', pendingLinkKey)!)).toMatchObject({
      visit: initial.visit, params: initial.params,
    });
    await act(async () => current().root.render(null));
    const restored = await render();
    await act(async () => gate.resolve());
    await flush();
    expect.soft(keys).toEqual([keys[0], keys[0]]);
    expect.soft(getComposerEditor().textContent).toBe(edit === 'text' ? 'My own idea' : 'Linked draft');
    expect.soft(mode()).toBe(edit === 'mode' ? 'motion' : 'design');
    expect.soft(restored.triggerName()).toBe(edit === 'model' ? 'Model B' : 'Model C');
    expect.soft(JSON.parse(readStorage('session', linkBackupKey)!)).toMatchObject({
      text: edit === 'text' ? 'My own idea' : 'Linked draft',
      modeId: edit === 'mode' ? 'motion' : 'design',
      ...(edit === 'module' ? { modeOptions: { designScenario: 'deck' } } : {}),
      promptLink: { model: edit === 'model' ? 'provider/b' : 'provider/c' },
    });
    expect(create).not.toHaveBeenCalled();
    if (edit === 'model') {
      await act(async () => current().container.querySelector<HTMLButtonElement>('.om-sa-send-btn')!.click());
      await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
      expect(create.mock.calls[0][0]).toMatchObject({ model: 'provider/b', turn: { model: 'provider/b' } });
    }
  });

  it('keeps pending edits together when the router commits a mode pick before reload', async () => {
    openPromptLink('provider/c');
    const gate = Promise.withResolvers<void>();
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...args) => {
      await gate.promise;
      return digest(...args);
    });
    await renderCloudModelPicker(undefined, { gameMode: false, requestedMode: 'research' });
    const picker = current().container.querySelector<HTMLButtonElement>('.om-sa-active-mode-pill [role="combobox"]')!;
    await act(async () => picker.click());
    const audio = document.querySelectorAll<HTMLElement>('.om-sa-creation-mode-menu [role="option"]')[4];
    await act(async () => audio.click());
    expect(current().container.querySelector('.om-sa-stream')?.getAttribute('data-mode')).toBe('audio');
    history.replaceState(null, '', '/agent?mode=audio');
    const render = () => renderCloudModelPicker(undefined, { gameMode: false, requestedMode: 'audio' });
    await render();
    await typeInComposer(getComposerEditor(), 'Soundtrack');
    expect.soft(readStorage('session', pendingLinkKey)).toContain('Soundtrack');
    await act(async () => current().root.render(null));
    await render();
    await act(async () => gate.resolve());
    await vi.waitFor(() => expect(getComposerEditor().textContent).toBe('Soundtrack'));
    expect(JSON.parse(readStorage('session', linkBackupKey)!)).toMatchObject({ text: 'Soundtrack', modeId: 'audio' });
  });

  it('keeps the linked URL until settlement when pending storage is blocked', async () => {
    openPromptLink('provider/c');
    const storage = await import('../../gameHostBoundary/storage');
    const write = storage.writeStorage;
    vi.spyOn(storage, 'writeStorage').mockImplementation((area, key, value) => {
      if (key === pendingLinkKey && value !== null) throw new DOMException('Storage unavailable', 'QuotaExceededError');
      write(area, key, value);
    });
    const gate = Promise.withResolvers<void>();
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (...args) => {
      await gate.promise;
      return digest(...args);
    });
    const { triggerName } = await renderCloudModelPicker(undefined, { gameMode: false });
    expect(location.search).toContain('prompt=Linked');
    expect(readStorage('session', pendingLinkKey)).toBeNull();
    history.replaceState(history.state, '', location.pathname + location.search + '#updated');
    await act(async () => gate.resolve());
    await vi.waitFor(() => expect(getComposerEditor().textContent).toBe('Linked draft'));
    expect(triggerName()).toBe('Model C');
    expect(location.search).toBe('');
    expect(location.hash).toBe('#updated');
  });

  it('discards a pending linked record owned by another document’s previous account', async () => {
    openPromptLink('provider/c');
    setPrivateSwrIdentity({ userId: 'second', workspaceId: 'two' });
    history.replaceState(null, '', '/agent');
    writeStorage('session', pendingLinkKey, JSON.stringify({
      visit: 'earlier', owner: 'first:one', logout: null, path: '/agent', params: 'prompt=Linked%20draft',
    }));
    const digest = vi.spyOn(crypto.subtle, 'digest');
    await renderCloudModelPicker(undefined, { gameMode: false });
    expect(digest).not.toHaveBeenCalled();
    expect(readStorage('session', pendingLinkKey)).toBeNull();
    expect(readStorage('session', linkBackupKey)).toBeNull();
    expect(getComposerEditor().textContent).toBe('');
  });

  it('recovers a linked visit through a reload before acquisition', async () => {
    openPromptLink('provider/c');
    const gate = Promise.withResolvers<void>();
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (...args) => {
      await gate.promise;
      return digest(...args);
    });
    await renderCloudModelPicker(undefined, { gameMode: false });
    expect(location.search).toBe('');
    expect(JSON.parse(readStorage('session', pendingLinkKey)!)).toMatchObject({
      visit: expect.any(String), params: expect.stringContaining('prompt=Linked+draft'),
    });
    await act(async () => current().root.render(null));
    gate.resolve();
    const { triggerName } = await renderCloudModelPicker(undefined, { gameMode: false });
    await vi.waitFor(() => expect(getComposerEditor().textContent).toBe('Linked draft'));
    expect(triggerName()).toBe('Model C');
    expect(readStorage('session', pendingLinkKey)).toBeNull();
    expect(location.search).toBe('');
  });

  it('retires a pending linked URL when New task cancels acquisition', async () => {
    openPromptLink('provider/c');
    const gate = Promise.withResolvers<void>();
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...args) => {
      await gate.promise;
      return digest(...args);
    });
    await renderCloudModelPicker(undefined, { gameMode: false });
    await act(async () => current().container.querySelector<HTMLButtonElement>('.om-sa-new-chat-btn')!.click());
    await act(async () => gate.resolve());
    await flush();
    expect(location.search).toBe('');
    expect(getComposerEditor().textContent).toBe('');
  });

  it('keeps linked edits through another reload during restoration', async () => {
    setPrivateSwrIdentity({ userId: 'first', workspaceId: 'one' });
    const { claimGuestSendDraft } = await import('../../utils/guestSendDraftSession');
    const prompts = await import('../promptDraft');
    openPromptLink('provider/c');
    await renderCloudModelPicker(undefined, { gameMode: false });
    await vi.waitFor(() => expect(getComposerEditor().textContent).toBe('Linked draft'));
    await typeInComposer(getComposerEditor(), 'Edited again');
    await act(async () => current().root.render(null));
    claimGuestSendDraft();
    expect(readStorage('session', linkBackupKey)).toContain('Edited again');
    const gate = Promise.withResolvers<string | null>();
    const pending = vi.spyOn(prompts, 'claimPromptLink').mockReturnValueOnce(gate.promise);
    await renderCloudModelPicker(undefined, { gameMode: false });
    expect(pending).toHaveBeenCalled();
    await act(async () => current().root.render(null));
    gate.resolve(null);
    expect(readStorage('session', linkBackupKey)).toContain('Edited again');
    claimGuestSendDraft();
    const { triggerName } = await renderCloudModelPicker(undefined, { gameMode: false });
    await vi.waitFor(() => expect(triggerName()).toBe('Model C'));
    expect(getComposerEditor().textContent).toContain('Edited again');
  });

  it('retains a linked snapshot during creation and retries a 503 with its model and attachments', async () => {
    setPrivateSwrIdentity({ userId: 'first', workspaceId: 'one' });
    openPromptLink('provider/c');
    history.replaceState(null, '', '/agent');
    const { saveGuestSendDraft } = await import('../../utils/guestSendDraftSession');
    const attachment = { kind: 'design-skill', id: 'grid', title: 'Grid' };
    saveGuestSendDraft({ text: 'Edited draft', attachments: [attachment], promptLink: {
      id: 'retry', owner: null, model: 'provider/c',
    } });
    const gate = Promise.withResolvers<Response>();
    const create = vi.fn();
    const { triggerName } = await renderCloudModelPicker('provider/b', {
      gameMode: false, onCreate: create, createFailure: () => create.mock.calls.length === 1 ? gate.promise : undefined,
    });
    await vi.waitFor(() => expect(triggerName()).toBe('Model C'));
    const send = () => act(async () => current().container.querySelector<HTMLButtonElement>('.om-sa-send-btn')!.click());
    await send();
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect.soft(readStorage('session', linkBackupKey)).toContain('Edited draft');
    await act(async () => gate.resolve(Response.json({ error: 'Unavailable' }, { status: 503 })));
    await vi.waitFor(() => expect(getComposerEditor().textContent).toContain('Edited draft'));
    expect.soft(triggerName()).toBe('Model C');
    expect.soft(JSON.parse(readStorage('session', linkBackupKey)!)).toMatchObject({
      text: 'Edited draft', attachments: [attachment], promptLink: { model: 'provider/c' },
    });
    await send();
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(create.mock.calls[1][0]).toMatchObject({
      model: 'provider/c', turn: { model: 'provider/c', attachments: [attachment], text: 'Edited draft' },
    });
    expect(readStorage('session', linkBackupKey)).toBeNull();
  });

  it('warns again on a second identical linked visit in the same workspace', async () => {
    const notice = () => [...document.querySelectorAll('*')].find(el =>
      el.textContent === 'The selected model isn’t available. Using the default model instead.');
    openPromptLink('missing');
    await renderCloudModelPicker(undefined, { gameMode: false });
    await vi.waitFor(() => expect(notice()).toBeDefined());
    const first = notice();
    await act(async () => current().container.querySelector<HTMLButtonElement>('.om-sa-new-chat-btn')!.click());
    openPromptLink('missing');
    await renderCloudModelPicker(undefined, { gameMode: false, homeVisit: 2 });
    await vi.waitFor(() => expect(getComposerEditor().textContent).toBe('Linked draft'));
    expect(notice()).toBeDefined();
    expect(notice()).not.toBe(first);
  });

  it('replaces a pending auto-send before applying a linked prompt', async () => {
    openPromptLink('provider/c');
    const create = vi.fn();
    queueSuperAgentHandoff({ prompt: 'Earlier request', newChat: true, autoSend: true }, { announce: false });
    await renderCloudModelPicker('provider/b', { gameMode: false, onCreate: create });
    await vi.waitFor(() => expect(getComposerEditor()?.textContent).toBe('Linked draft'));
    expect(create).not.toHaveBeenCalled();
  });

  it('accepts a fresh linked visit immediately after New task', async () => {
    openPromptLink('provider/c');
    await renderCloudModelPicker(undefined, { gameMode: false });
    await vi.waitFor(() => expect(getComposerEditor().textContent).toBe('Linked draft'));
    await act(async () => current().container.querySelector<HTMLButtonElement>('.om-sa-new-chat-btn')!.click());
    expect(getComposerEditor().textContent).toBe('');
    await act(async () => current().root.render(null));
    openPromptLink('provider/c');
    await renderCloudModelPicker(undefined, { gameMode: false });
    await vi.waitFor(() => expect(getComposerEditor().textContent).toBe('Linked draft'));
  });

  it('sends the displayed linked model on explicit confirmation only and consumes the backup', async () => {
    openPromptLink('provider/c');
    const create = vi.fn();
    const clicks = vi.spyOn(trackingV2, 'trackV2ElementClicked');
    const { triggerName, saved } = await renderCloudModelPicker('provider/b', { gameMode: false, onCreate: create });
    await vi.waitFor(() => expect(triggerName()).toBe('Model C'));
    expect(create).not.toHaveBeenCalled();
    await act(async () => current().container.querySelector<HTMLButtonElement>('.om-sa-send-btn')!.click());
    await vi.waitFor(() => expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      model: 'provider/c', turn: expect.objectContaining({ model: 'provider/c' }),
    })));
    expect(saved).not.toHaveBeenCalled();
    expect(clicks).toHaveBeenCalledWith(expect.objectContaining({ option_value: 'landing_home' }), expect.anything());
    expect(readStorage('session', linkBackupKey)).toBeNull();
  });

  it('restores a linked guest draft on login, adopts edits and retires it on an account switch', async () => {
    openPromptLink('provider/c');
    setCachedCloudDisklessMode(true);
    setCloudAuthHint('guest');
    onTestFinished(() => { setCloudAuthHint(null); setCachedCloudDisklessMode(null); });
    await renderCloudModelPicker(undefined, { gameMode: false });
    await vi.waitFor(() => expect(readStorage('session', linkBackupKey)).toContain('Linked draft'));
    expect(JSON.parse(readStorage('session', linkBackupKey)!)).toMatchObject({
      logoutRevision: expect.toBeOneOf([null, expect.any(String)]), promptLink: { source: 'landing_home' },
    });
    await typeInComposer(getComposerEditor(), 'Edited draft');
    await act(async () => current().root.render(null));
    setCloudAuthHint('authenticated');
    setPrivateSwrIdentity({ userId: 'first', workspaceId: 'one' });
    const { triggerName } = await renderCloudModelPicker('provider/b', { gameMode: false });
    await vi.waitFor(() => expect(triggerName()).toBe('Model C'));
    expect(getComposerEditor().textContent).toContain('Edited draft');
    expect(JSON.parse(readStorage('session', linkBackupKey)!)).toMatchObject({ promptLink: { source: 'landing_home' } });
    await act(async () => { setPrivateSwrIdentity({ userId: 'second', workspaceId: 'two' }); });
    expect(readStorage('session', linkBackupKey)).toBeNull();
  });

  it('keeps the last cloud pick through an upgrade and saves the newly unlocked pick', async () => {
    let preview = true;
    const { saved, triggerName } = await renderCloudModelPicker('provider/b', { preview: () => preview });
    await vi.waitFor(() => expect(triggerName()).toBe('Model B'));
    const open = () => act(async () => current().container.querySelector<HTMLButtonElement>('.om-sa-model-trigger')!.click());
    await open();
    await vi.waitFor(() => expect(document.querySelector('[data-locked] strong')?.textContent).toBe('Model C'));
    preview = false;
    await act(async () => notifyRuntimesChanged());
    if (!document.querySelector('.om-sa-model-list')) await open();
    const matches = () => [...document.querySelectorAll<HTMLButtonElement>('.om-sa-model-row [role="option"]')].filter(el => el.textContent?.includes('Model C'));
    await vi.waitFor(() => expect(matches().map(el => el.closest('[data-locked]'))).toEqual([null]));
    expect(saved).not.toHaveBeenCalled();
    await act(async () => matches()[0].click());
    await vi.waitFor(() => expect(saved).toHaveBeenCalledExactlyOnceWith({ cloudModel: 'provider/c' }));
    expect(triggerName()).toBe('Model C');
  });

  it('falls back to the Pilot default when the remembered cloud model is no longer listed', async () => {
    const { saved, triggerName } = await renderCloudModelPicker('provider/retired');
    await vi.waitFor(() => expect(triggerName()).toBe('Model A'));
    expect(saved).not.toHaveBeenCalled();
  });

  it('uses the Pilot default when the cloud model preference cannot be read', async () => {
    const { triggerName } = await renderCloudModelPicker(undefined, { failRead: true });
    await vi.waitFor(() => expect(triggerName()).toBe('Model A'));
  });

  it('starts a new cloud conversation on the last pick instead of the model of the chat just viewed', async () => {
    const chat: SuperAgentChat = { ...sampleChat, runtimeId: 'service:pilot', engine: 'pilot', model: 'provider/c',
      threadId: 'thread-viewed', state: 'idle', approvals: [], artifacts: [] };
    const { saved, triggerName } = await renderCloudModelPicker('provider/b', { chat });
    await vi.waitFor(() => expect(triggerName()).toBe('Model C'));
    await act(async () => current().container.querySelector<HTMLButtonElement>('.om-sa-new-chat-btn')!.click());
    await vi.waitFor(() => expect(triggerName()).toBe('Model B'));
    expect(saved).not.toHaveBeenCalled();
  });

  it.each([
    ['the chat arrives before the runtime list', 'idle'],
    ['the open chat is still running', 'running'],
  ] as const)('starts a new cloud conversation on the last pick when %s', async (_case, state) => {
    const chat: SuperAgentChat = { ...sampleChat, runtimeId: 'service:pilot', engine: 'pilot', model: 'provider/c',
      threadId: 'thread-viewed', state, approvals: [], artifacts: [] };
    const { saved, triggerName, preferenceReads } = await renderCloudModelPicker('provider/b', { chat, runtimesAfterChat: true });
    await vi.waitFor(() => expect(triggerName()).toBe('Model C'));
    // The remembered pick is read while the chat is open, before New conversation needs it.
    await vi.waitFor(() => expect(preferenceReads()).toBe(1));
    await act(async () => current().container.querySelector<HTMLButtonElement>('.om-sa-new-chat-btn')!.click());
    await vi.waitFor(() => expect(triggerName()).toBe('Model B'));
    expect(saved).not.toHaveBeenCalled();
  });

  it('follows the Pilot default even when deepseek-v4.1-flash-1214 is also listed and sends default on first turn', async () => {
    const chat: SuperAgentChat = { ...sampleChat, runtimeId: 'service:pilot', engine: 'pilot', model: 'provider/a',
      state: 'idle', messages: [], approvals: [], artifacts: [], activeArtifactId: undefined };
    const turns = vi.fn();
    const extraModel = { id: 'deepseek/deepseek-v4.1-flash-1214', label: 'deepseek-v4.1-flash-1214' };
    const { triggerName, saved } = await renderCloudModelPicker(undefined, { chat, extraModel, onTurn: turns, gameMode: false });
    await vi.waitFor(() => expect(triggerName()).toBe('Model A'));
    await typeInComposer(getComposerEditor(), 'Make a game.');
    await act(async () => current().container.querySelector<HTMLButtonElement>('.om-sa-send-btn')!.click());
    await vi.waitFor(() => expect(turns).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: 'default' })));
    expect(saved).not.toHaveBeenCalled();
  });

  it('keeps the remembered cloud model in a draft and sends it as chosen', async () => {
    const chat: SuperAgentChat = { ...sampleChat, runtimeId: 'service:pilot', engine: 'pilot', model: 'provider/a',
      state: 'idle', messages: [], approvals: [], artifacts: [], activeArtifactId: undefined };
    const turns = vi.fn();
    const { triggerName } = await renderCloudModelPicker('provider/b', { chat, onTurn: turns, gameMode: false });
    await vi.waitFor(() => expect(triggerName()).toBe('Model B'));
    await typeInComposer(getComposerEditor(), 'Make a game.');
    await act(async () => current().container.querySelector<HTMLButtonElement>('.om-sa-send-btn')!.click());
    await vi.waitFor(() => expect(turns).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: 'provider/b' })));
  });

  it('does not restore a copied linked backup while another tab owns it', async () => {
    const { claimPromptLink } = await import('../promptDraft');
    const { saveGuestSendDraft } = await import('../../utils/guestSendDraftSession');
    const owner = new AbortController();
    onTestFinished(() => {
      owner.abort();
      setCloudAuthHint(null);
      setCachedCloudDisklessMode(null);
      writeStorage('session', linkBackupKey, null);
    });
    setCachedCloudDisklessMode(true);
    setCloudAuthHint('guest');
    const id = await claimPromptLink({ prompt: 'Already open' }, owner.signal);
    saveGuestSendDraft({ text: 'Already open', promptLink: { id, owner: null, model: 'provider/c' } });
    await renderCloudModelPicker(undefined, { gameMode: false });
    await flush();
    expect(getComposerEditor().textContent).toBe('');
    expect(readStorage('session', linkBackupKey)).toBeNull();
  });

  it('holds one linked claim only while the original tab is alive', async () => {
    const { claimPromptLink } = await import('../promptDraft');
    const link = { prompt: 'A long prompt'.repeat(250), mode: 'motion' as const, model: 'cloud/chat' };
    const first = new AbortController();
    const second = new AbortController();
    try {
      const claims = await Promise.all([claimPromptLink(link, first.signal), claimPromptLink(link, second.signal)]);
      expect(claims.filter(Boolean)).toHaveLength(1);
      const [owner, other] = claims[0] ? [first, second] : [second, first];
      expect(await claimPromptLink(link, other.signal)).toBeNull();
      owner.abort();
      expect(await claimPromptLink(link, other.signal)).toBeTruthy();
    } finally {
      first.abort();
      second.abort();
    }
  });
}
