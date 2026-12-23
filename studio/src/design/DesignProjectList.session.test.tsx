// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetPublicBaseCache } from '../../../shared/public-base';
import { readWorkspacePage } from '../motion/workspacePageRouting';
import { ApplicationAccountMenu } from '../motion/ApplicationChrome';
import { DesignProjectEditor } from './DesignProjectEditor';
import { I18nProvider } from '../i18n/I18n';
import { resetAccountSummaryCacheForTest, useAccountSummary } from '../motion/AccountSettings';
import { safeLocalStorage } from '../utils/safeStorage';
import { returnToTab, simulateBrowserEvent } from '../motion/accountReturnTest';
import { PRIVATE_SCOPE_STORAGE_KEY } from '../motion/privateAccountStorage';
import { dispatchPrivateAccountChanged, getPrivateSwrIdentity, setPrivateSwrIdentity } from '../motion/swrCache';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { DesignProjectList } from './DesignProjectList';
import { designClient } from './designClient';
import { OD_SESSION_CHANNEL_NAME, resetOdSessionChannelForTest } from '../motion/odSessionChannel';

const redirect = vi.hoisted(() => vi.fn());
vi.mock('../utils/motionLane', async original => ({
  ...await original<typeof import('../utils/motionLane')>(), redirectAfterLogout: redirect,
}));

const request = vi.hoisted(() => {
  // Node shares BroadcastChannel names across parallel test workers.
  vi.stubGlobal('BroadcastChannel', class extends BroadcastChannel {
    constructor(name: string) { super('design-list-test:' + name); }
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  const meta = document.createElement('meta');
  meta.name = 'od-public-base';
  meta.content = '/studio';
  Object.assign(meta.dataset, {
    amrSignoutEnabled: '1', amrSignoutOrigin: location.origin,
    origin: location.origin, api: '/studio/_api/site', auth: '/studio/_api/game', assets: '/studio-assets/game/abc1234',
  });
  const auth = document.createElement('meta');
  auth.name = 'openmotion-auth';
  auth.content = 'authenticated';
  document.head.append(meta, auth);
  return vi.fn();
});
afterAll(() => {
  resetOdSessionChannelForTest();
  vi.unstubAllGlobals();
});
vi.mock('../motion/gatewayClient', () => ({ gatewayRequest: request }));
vi.mock('../motion/odSilentSignIn', async original => ({
  ...await original<typeof import('../motion/odSilentSignIn')>(), startOdSilentSignInIfEligible: () => null,
}));

const account = (id: string) => ({ authenticated: true, user: { id, displayName: id }, activeWorkspace: { id: 'default' } });
const identity = (id: string) => Response.json({ ...account(id), activeWorkspaceId: 'default' });
const signedOut = () => Response.json({ errorCode: 'auth_required' }, { status: 401 });
const probe = vi.fn();
const cards = (title: string) => Response.json({ projects: [{
  id: title, title, scenario: 'prototype', entry: 'index.html', source: 'blank', revision: 'b'.repeat(64),
  createdAt: 1, updatedAt: 1, trashedAt: null, templateId: null, designSystemId: null, versionId: null, versionLabel: null,
}] });

const openProject = vi.fn();

function Shell({ projectId, embedded = false }: { projectId?: string; embedded?: boolean }) {
  useAccountSummary({ recheckOnReturn: true });
  return <I18nProvider>
    {embedded && <ApplicationAccountMenu trackingPage="studio" settings={null} openSettings={vi.fn()} />}
    {projectId
    ? <DesignProjectEditor projectId={projectId} embedded={embedded} controlledViewMode={embedded ? 'code' : undefined} chatId={embedded ? 'chat' : null} onBack={vi.fn()} />
    : <DesignProjectList onOpen={openProject} />}</I18nProvider>;
}

const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
let reads = 0;
let nextList: () => Promise<Response>;

beforeEach(() => {
  openProject.mockClear();
  redirect.mockClear();
  resetAccountSummaryCacheForTest();
  setCachedCloudDisklessMode(true);
  setPrivateSwrIdentity(null);
  request.mockReset().mockResolvedValue(account('first'));
  probe.mockReset().mockImplementation(async () => identity('second'));
  reads = 0;
  nextList = async () => cards('First card');
  vi.spyOn(designClient, 'detectEditors').mockResolvedValue({ editors: [] });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (String(input) === '/auth/me' || String(input) === '/auth/session') return probe();
    if (!String(input).includes('/design/projects')) return Response.json({});
    reads++;
    return nextList();
  });
  document.body.append(host);
  root = createRoot(host);
});

async function mountList(verified = true) {
  if (verified) setPrivateSwrIdentity({ userId: 'first', workspaceId: 'default' });
  await act(async () => root.render(<Shell />));
  expect(host.textContent).toContain('First card');
}

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  setPrivateSwrIdentity(null);
  setCachedCloudDisklessMode(null);
});

it.each(['logout', 'switch', 'list failure', 'same owner', 'summary failure', 'ambiguous'])(
  'rechecks a visible design list on return (%s)', async outcome => {
    await mountList();
    const input = host.querySelector<HTMLInputElement>('input[type=search]')!;
    expect(input).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'First');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    host.scrollTop = 80;
    const before = request.mock.calls.length;
    if (outcome === 'logout') probe.mockResolvedValueOnce(signedOut());
    if (outcome === 'same owner') probe.mockResolvedValueOnce(identity('first'));
    if (outcome === 'summary failure') request.mockRejectedValue(new Error('Offline'));
    else if (outcome === 'ambiguous') request.mockResolvedValue({});
    else if (outcome === 'logout') request.mockResolvedValue({ authenticated: false });
    else if (outcome !== 'same owner') request.mockResolvedValue(account('second'));
    nextList = async () => outcome === 'list failure' ? new Response(null, { status: 503 }) : cards('Next card');
    await act(async () => {
      if (outcome === 'switch') returnToTab('visibilitychange');
      else returnToTab();
    });
    expect(probe).toHaveBeenCalledOnce();
    expect(request.mock.calls.length - before).toBe(outcome === 'same owner' || outcome === 'logout' ? 0 : 1);
    if (outcome === 'same owner' || outcome === 'summary failure' || outcome === 'ambiguous') {
      expect(host.querySelector('input[type=search]')).toBe(input);
      expect(input.value).toBe('First');
      expect(host.scrollTop).toBe(80);
      expect(reads).toBe(1);
      expect(host.textContent).toContain('First card');
    } else {
      expect(host.textContent).not.toContain('First card');
      if (outcome === 'logout') expect(reads).toBe(1);
      if (outcome === 'switch') expect(host.textContent).toContain('Next card');
    }
  },
);

it.each([true, false])('keeps an account read across navigation from recheckOnReturn=%s', async enabled => {
  const observe = vi.fn<(refresh: ReturnType<typeof useAccountSummary>['refresh']) => void>();
  function Consumer({ active }: { active: boolean }) {
    observe(useAccountSummary({ eager: false, recheckOnReturn: active }).refresh);
    return null;
  }
  await act(async () => root.render(<Consumer active={enabled} />));
  const [refresh] = observe.mock.lastCall!;
  await act(async () => { await refresh(); });
  const pending = Promise.withResolvers<unknown>();
  request.mockReturnValueOnce(pending.promise);
  const read = refresh();
  await act(async () => root.render(<Consumer active={!enabled} />));
  await act(async () => { pending.resolve(account('second')); await read; });
  expect(getPrivateSwrIdentity()).toBe('second:default');
  expect(observe.mock.lastCall![0]).toBe(refresh);
});

it.each(['', '/studio'])('checks a quick return before leaving for Explore under "%s"', async prefix => {
  await onDesignRoute(prefix, null, async () => {
    function RoutedList() {
      const page = readWorkspacePage(location.search, location.hash, location.pathname);
      const active = page.designScene === 'projects';
      useAccountSummary({ recheckOnReturn: active });
      return active ? <I18nProvider><DesignProjectList onOpen={openProject} /></I18nProvider> : null;
    }
    const navigate = async (path: string) => {
      history.replaceState(null, '', prefix + path);
      await act(async () => root.render(<RoutedList />));
    };
    await navigate('/design/projects');
    expect(host.textContent).toContain('First card');
    vi.useFakeTimers();
    try {
      probe.mockResolvedValueOnce(identity('first'));
      await act(async () => { returnToTab(); });
      const before = request.mock.calls.length;
      await vi.advanceTimersByTimeAsync(180);
      request.mockResolvedValue(account('second'));
      nextList = async () => cards('Second card');
      returnToTab();
      returnToTab('visibilitychange');
      await navigate('/explore');
      expect(probe).toHaveBeenCalledTimes(2);
      await navigate('/design/projects');
      expect(host.textContent).toContain('Second card');
      expect(getPrivateSwrIdentity()).toBe('second:default');
      expect(request).toHaveBeenCalledTimes(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });
});

it.each(['menu', 'rename'])('closes the previous %s before the new list resolves', async mode => {
  const summary = Promise.withResolvers<unknown>();
  request.mockReturnValueOnce(summary.promise);
  await mountList(false);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Project actions"]')!.click());
  expect(document.querySelector('.om-design-popover')).toBeTruthy();
  if (mode === 'rename') {
    const rename = Array.from(document.querySelectorAll('.om-design-popover button')).find(btn => btn.textContent === 'Rename');
    await act(async () => (rename as HTMLButtonElement).click());
    expect(host.querySelector('article input')).toBeTruthy();
  }
  const retained = mode === 'rename' ? host.querySelector('article input') : document.querySelector('.om-design-popover');
  await act(async () => summary.resolve(account('first')));
  expect(retained?.isConnected).toBe(true);
  expect(reads).toBe(1);
  const pending = Promise.withResolvers<Response>();
  nextList = () => pending.promise;
  request.mockResolvedValue(account('second'));
  await act(async () => { returnToTab(); });
  expect(host.querySelector('article')).toBeNull();
  expect(document.querySelector('.om-design-popover')).toBeNull();
  await act(async () => pending.resolve(cards('Next card')));
  expect(host.textContent).toContain('Next card');
});

it('keeps the mounted card when a login supersedes a pending logout for the same owner', async () => {
  await mountList();
  const card = host.querySelector('article');
  const stale = Promise.withResolvers<unknown>();
  request.mockClear().mockImplementationOnce(() => stale.promise);
  for (const reason of ['logout', 'login']) {
    await notifySession(reason);
    expect(host.querySelector('article')).toBe(card);
  }
  await act(async () => stale.resolve({ authenticated: false }));
  expect(host.querySelector('article')).toBe(card);
  expect(reads).toBe(1);
});

async function onDesignRoute(prefix: string, projectId: string | null, test: () => Promise<void>) {
  const base = document.querySelector<HTMLMetaElement>('meta[name="od-public-base"]')!;
  if (!prefix) base.remove();
  resetPublicBaseCache();
  try {
    history.replaceState(null, '', prefix + '/design/projects' + (projectId ? '/' + projectId : ''));
    const page = readWorkspacePage(location.search, location.hash, location.pathname);
    expect(page.designScene).toBe('projects');
    expect(page.designProject ?? null).toBe(projectId);
    await test();
  } finally {
    history.replaceState(null, '', '/');
    if (!prefix) document.head.append(base);
    resetPublicBaseCache();
  }
}

const id = '22222222-2222-4222-8222-222222222222';

async function editSource(embedded = false) {
  const revision = 'b'.repeat(64);
  vi.spyOn(designClient, 'getProject').mockResolvedValue({ project: {
    id, title: 'Prototype', scenario: 'prototype', entry: 'index.html', source: 'blank', revision,
    createdAt: 1, updatedAt: 1, trashedAt: null, templateId: null, designSystemId: null, versionId: null, versionLabel: null,
    path: '', previewUrl: '', editorUrl: '', openComments: 0,
    files: [{ path: 'index.html', size: 5, sha256: revision, kind: 'html' }],
  } });
  vi.spyOn(designClient, 'readFile').mockResolvedValue({
    path: 'index.html', content: 'saved', revision, size: 5, nextOffset: null,
  });
  await act(async () => root.render(<Shell projectId={id} embedded={embedded} />));
  for (const label of embedded ? ['Edit source'] : ['Code', 'Edit source']) {
    const button = Array.from(host.querySelectorAll('button')).find(item => item.textContent?.includes(label));
    await act(async () => button!.click());
  }
  const editor = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Source editor"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, 'unsaved source');
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return editor;
}

it('loads projects after signing back in from a verified guest state', async () => {
  await mountList();
  probe.mockResolvedValueOnce(signedOut());
  await act(async () => { returnToTab(); });
  expect(host.textContent).not.toContain('First card');
  request.mockResolvedValue(account('second'));
  nextList = async () => cards('Second card');
  await act(async () => { returnToTab(); });
  expect(host.textContent).toContain('Second card');
});

async function notifySession(reason: string, consoleNotice = false) {
  const channel = new BroadcastChannel(consoleNotice ? 'od-auth-session' : OD_SESSION_CHANNEL_NAME);
  const before = request.mock.calls.length;
  try {
    await act(async () => {
      channel.postMessage(consoleNotice ? { type: 'signed_out', confirmedAtMs: Date.now() } : { type: 'od-session-changed', source: 'cloud', reason });
      await vi.waitFor(() => expect(request.mock.calls.length).toBeGreaterThan(before));
    });
  } finally {
    channel.close();
  }
}

for (const prefix of ['', '/studio']) {
  it.each(['logout', 'switch', 'same owner'])('rechecks the menu and embedded Design editor after a failed notice (%s) at ' + prefix + '/agent', async outcome => {
    history.replaceState(null, '', prefix + '/agent');
    try {
      const editor = await editSource(true);
      request.mockRejectedValueOnce(new Error('Offline'));
      await notifySession('switch');
      expect(editor.isConnected).toBe(true);
      expect(editor.value).toBe('unsaved source');
      const next = outcome === 'switch' ? 'second' : 'first';
      request.mockResolvedValue(account(next));
      probe.mockResolvedValueOnce(outcome === 'logout' ? signedOut() : identity(next));
      await act(async () => {
        returnToTab();
        returnToTab('visibilitychange');
        await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
      });
      expect(getPrivateSwrIdentity()).toBe(outcome === 'logout' ? null : next + ':default');
      expect(editor.isConnected).toBe(outcome === 'same owner');
      if (outcome === 'same owner') expect(editor.value).toBe('unsaved source');
    } finally {
      history.replaceState(null, '', '/');
    }
  });

  it('handles a confirmed account menu logout while the Design check is pending at ' + prefix, async () => {
    await onDesignRoute(prefix, id, async () => {
      const editor = await editSource(true);
      const pending = Promise.withResolvers<Response>();
      probe.mockReturnValueOnce(pending.promise);
      await act(async () => { returnToTab(); });
      expect(editor.isConnected).toBe(true);
      request.mockResolvedValue({ authenticated: false });
      await act(async () => { dispatchPrivateAccountChanged(false); });
      expect(editor.isConnected).toBe(false);
      expect(redirect).toHaveBeenCalledTimes(prefix ? 1 : 0);
      await act(async () => pending.resolve(identity('second')));
      expect(getPrivateSwrIdentity()).toBeNull();
      expect(redirect).toHaveBeenCalledTimes(prefix ? 1 : 0);
    });
  });

  it('leaves only a merged private route on confirmed logout after focus at ' + prefix + '/design/projects', async () => {
    await onDesignRoute(prefix, null, async () => {
      await mountList();
      probe.mockResolvedValueOnce(signedOut());
      await act(async () => { returnToTab(); });
      expect(redirect).toHaveBeenCalledTimes(prefix ? 1 : 0);
    });
  });

  it.each(['logout', 'switch'])('clears a confirmed list during a pending read on %s at ' + prefix + '/design/projects', async reason => {
    await onDesignRoute(prefix, null, async () => {
      await mountList();
      const pending = Promise.withResolvers<Response>();
      nextList = () => pending.promise;
      await act(async () => { Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Trash')!.click(); });
      expect(reads).toBe(2);
      request.mockResolvedValue(reason === 'logout' ? { authenticated: false } : account('second'));
      nextList = async () => cards('Next card');
      await notifySession(reason);
      expect(getPrivateSwrIdentity()).toBe(reason === 'logout' ? null : 'second:default');
      expect(host.textContent).not.toContain('First card');
      await act(async () => pending.resolve(cards('Late card')));
      expect(host.textContent).not.toContain('Late card');
      if (reason === 'switch') expect(host.textContent).toContain('Next card');
      else expect(reads).toBe(2);
    });
  });

  it.each(['logout', 'switch'])('removes confirmed source on %s at ' + prefix + '/design/projects', async reason => {
    await onDesignRoute(prefix, id, async () => {
      const editor = await editSource();
      expect(getPrivateSwrIdentity()).toBe('first:default');
      vi.mocked(designClient.getProject).mockRejectedValue(new Error('Unavailable'));
      request.mockResolvedValue(reason === 'logout' ? { authenticated: false } : account('second'));
      await notifySession(reason);
      expect(editor.isConnected).toBe(false);
      expect(designClient.getProject).toHaveBeenCalledTimes(reason === 'logout' ? 1 : 2);
    });
  });

  it.each(['slow', 'login', 'logout then login'])('resolves unverified source ownership on %s at ' + prefix + '/design/projects', async mode => {
    const first = Promise.withResolvers<unknown>();
    request.mockReturnValueOnce(first.promise);
    await onDesignRoute(prefix, id, async () => {
      const editor = await editSource();
      expect(getPrivateSwrIdentity()).toBeNull();
      const stale = Promise.withResolvers<unknown>();
      if (mode === 'logout then login') {
        request.mockReturnValueOnce(stale.promise);
        await notifySession('logout');
        expect(editor.isConnected).toBe(false);
      }
      if (mode !== 'slow') await notifySession('login');
      await act(async () => {
        stale.resolve({ authenticated: false });
        first.resolve(account('first'));
      });
      expect(getPrivateSwrIdentity()).toBe('first:default');
      if (mode === 'logout then login') {
        expect(editor.isConnected).toBe(false);
        expect(designClient.getProject).toHaveBeenCalledTimes(2);
      } else {
        expect(host.querySelector('textarea[aria-label="Source editor"]')).toBe(editor);
        expect(editor.value).toBe('unsaved source');
        expect(designClient.getProject).toHaveBeenCalledOnce();
      }
    });
  });

  it.each(['create', 'import'])('ignores late %s completion at ' + prefix + '/design/projects', async action => {
    await onDesignRoute(prefix, null, async () => {
      await mountList();
      const pending = Promise.withResolvers<void>();
      const project = (await cards('Previous project').json()).projects[0];
      if (action === 'create') {
        const create = vi.spyOn(designClient, 'createProject').mockImplementation(async () => {
          await pending.promise;
          return { project };
        });
        await act(async () => Array.from(host.querySelectorAll('button')).find(btn => btn.textContent === 'New project')!.click());
        await act(async () => document.querySelector<HTMLButtonElement>('.om-design-popover button')!.click());
        expect(create).toHaveBeenCalledOnce();
      } else {
        const upload = vi.spyOn(designClient, 'importZipFile').mockImplementation(async () => {
          await pending.promise;
          return { projects: [project] };
        });
        const input = host.querySelector<HTMLInputElement>('input[type=file]')!;
        Object.defineProperty(input, 'files', { value: [new File(['file'], 'project.zip')] });
        await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
        expect(upload).toHaveBeenCalledOnce();
      }
      request.mockResolvedValue(account('second'));
      nextList = async () => cards('Second card');
      await notifySession('switch');
      const count = reads;
      await act(async () => pending.resolve());
      expect(openProject).not.toHaveBeenCalled();
      expect(host.textContent).toContain('Second card');
      expect(reads).toBe(count);
    });
  });
}

it.each(['console', 'site'])('retires a stale title when another tab clears storage during %s logout', async source => {
  await mountList();
  const pending = Promise.withResolvers<Response>();
  nextList = () => pending.promise;
  await act(async () => Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Trash')!.click());
  expect(reads).toBe(2);
  const logout = Promise.withResolvers<unknown>();
  request.mockReturnValue(logout.promise);
  await notifySession('logout', source === 'console');
  await act(async () => {
    safeLocalStorage()!.removeItem(PRIVATE_SCOPE_STORAGE_KEY);
    simulateBrowserEvent(window, new StorageEvent('storage', { key: PRIVATE_SCOPE_STORAGE_KEY }));
  });
  await act(async () => logout.resolve({ authenticated: false }));
  await act(async () => pending.resolve(cards('Stale title')));
  expect(host.textContent).not.toContain('Stale title');
  expect(host.querySelector('article')).toBeNull();
  request.mockResolvedValue(account('second'));
  nextList = async () => cards('Second card');
  await notifySession('login');
  expect(host.textContent).toContain('Second card');
});

it.each(['console', 'site'])('keeps a pending %s confirmation through an offline activation', async source => {
  await mountList();
  const logout = Promise.withResolvers<unknown>();
  request.mockReturnValue(logout.promise);
  await notifySession('logout', source === 'console');
  probe.mockRejectedValue(new Error('Offline'));
  await act(async () => { returnToTab(); });
  await act(async () => logout.resolve({ authenticated: false }));
  expect(host.textContent).not.toContain('First card');
  expect(getPrivateSwrIdentity()).toBeNull();
});

it('retires projects on confirmed logout even before the first account summary settles', async () => {
  const initial = Promise.withResolvers<unknown>();
  request.mockReturnValueOnce(initial.promise);
  await mountList(false);
  request.mockResolvedValue({ authenticated: false });
  await notifySession('logout', true);
  await act(async () => initial.resolve(account('first')));
  expect(host.textContent).not.toContain('First card');
  expect(getPrivateSwrIdentity()).toBeNull();
});

async function publishSiblingScope(userId: string) {
  await act(async () => {
    const storageArea = safeLocalStorage()!;
    const newValue = userId + ':default';
    storageArea.setItem(PRIVATE_SCOPE_STORAGE_KEY, newValue);
    simulateBrowserEvent(window, new StorageEvent('storage', { key: PRIVATE_SCOPE_STORAGE_KEY, newValue, storageArea }));
  });
}

it.each(['earlyOverlap', 'earlyLate', 'earlySwitch', 'initial503', 'earlySame'])(
  'binds visible cards before the first successful summary (%s)', async scenario => {
    const initial = Promise.withResolvers<unknown>();
    if (scenario === 'initial503') request.mockRejectedValue(Object.assign(new Error('Unavailable'), { status: 503 }));
    else request.mockReturnValue(initial.promise);
    await mountList(false);
    const card = host.querySelector('article');
    await publishSiblingScope('first');
    const late = Promise.withResolvers<Response>();
    if (scenario === 'earlyLate') {
      nextList = () => late.promise;
      await act(async () => Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Trash')!.click());
      expect(reads).toBe(2);
    }
    const logout = Promise.withResolvers<unknown>();
    if (scenario === 'earlyOverlap' || scenario === 'earlyLate') {
      request.mockReturnValue(logout.promise);
      await notifySession('logout', true);
    }
    const same = scenario === 'earlySame';
    nextList = async () => cards('Next card');
    // A sibling can replace the shared scope before this tab confirms either owner.
    if (scenario === 'earlySwitch') await publishSiblingScope('second');
    request.mockResolvedValue(account(same ? 'first' : 'second'));
    await notifySession('login');
    await act(async () => {
      initial.resolve(account('first'));
      logout.resolve({ authenticated: false });
      late.resolve(cards('Stale title'));
    });
    expect(getPrivateSwrIdentity()).toBe((same ? 'first' : 'second') + ':default');
    if (same) {
      expect(host.querySelector('article')).toBe(card);
      expect(reads).toBe(1);
    } else {
      expect(host.textContent).not.toContain('Stale title');
      expect(host.textContent).not.toContain('First card');
      expect(host.textContent).toContain('Next card');
    }
  },
);

it.each(['first', 'second'])('compares the first verified account with the scope at mount (%s)', async owner => {
  const initial = Promise.withResolvers<unknown>();
  request.mockReturnValueOnce(initial.promise);
  await mountList();
  const card = host.querySelector('article');
  nextList = async () => cards('Next card');
  await act(async () => initial.resolve(account(owner)));
  expect(card?.isConnected).toBe(owner === 'first');
  expect(host.textContent).toContain(owner === 'first' ? 'First card' : 'Next card');
});

it('earlyDraft discards unverified source on a switch without a prior shared scope', async () => {
  const initial = Promise.withResolvers<unknown>();
  request.mockReturnValue(initial.promise);
  const editor = await editSource();
  request.mockResolvedValue(account('second'));
  vi.mocked(designClient.getProject).mockRejectedValue(new Error('Unavailable'));
  await notifySession('switch');
  await act(async () => initial.resolve(account('first')));
  expect(getPrivateSwrIdentity()).toBe('second:default');
  expect(editor.isConnected).toBe(false);
  expect(host.textContent).not.toContain('unsaved source');
});

it('earlyUpload prevents an import started before account hydration from opening the previous project', async () => {
  const initial = Promise.withResolvers<unknown>();
  request.mockReturnValue(initial.promise);
  await mountList(false);
  await publishSiblingScope('first');
  const pending = Promise.withResolvers<void>();
  const project = (await cards('Previous project').json()).projects[0];
  const upload = vi.spyOn(designClient, 'importZipFile').mockImplementation(async () => {
    await pending.promise;
    return { projects: [project] };
  });
  const input = host.querySelector<HTMLInputElement>('input[type=file]')!;
  Object.defineProperty(input, 'files', { value: [new File(['file'], 'project.zip')] });
  await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(upload).toHaveBeenCalledOnce();
  request.mockResolvedValue(account('second'));
  nextList = async () => cards('Next card');
  await notifySession('switch');
  await act(async () => { initial.resolve(account('first')); pending.resolve(); });
  expect(openProject).not.toHaveBeenCalled();
  expect(host.textContent).toContain('Next card');
});

it.each(['same owner', 'plain 401', 'offline', 'guest'])(
  'draftSingle checks a summary 401 against the session before retiring source (%s)', async outcome => {
    await onDesignRoute('/studio', id, async () => {
      const editor = await editSource();
      if (outcome === 'offline') probe.mockRejectedValueOnce(new Error('Offline'));
      else if (outcome === 'guest') probe.mockResolvedValueOnce(signedOut());
      else if (outcome === 'plain 401') probe.mockResolvedValueOnce(Response.json({}, { status: 401 }));
      else probe.mockResolvedValueOnce(identity('first'));
      request.mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { status: 401 }));
      await notifySession('login');
      if (outcome === 'guest') {
        expect(editor.isConnected).toBe(false);
        expect(getPrivateSwrIdentity()).toBeNull();
      } else {
        expect(editor.isConnected).toBe(true);
        expect(editor.value).toBe('unsaved source');
        expect(redirect).not.toHaveBeenCalled();
        expect(getPrivateSwrIdentity()).toBe('first:default');
      }
      expect(probe).toHaveBeenCalledOnce();
    });
  },
);
