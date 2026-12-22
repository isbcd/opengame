// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetPublicBaseCache } from '../../../shared/public-base';
import { readWorkspacePage } from '../motion/workspacePageRouting';
import { DesignProjectEditor } from './DesignProjectEditor';
import { I18nProvider } from '../i18n/I18n';
import { resetAccountSummaryCacheForTest, useAccountSummary } from '../motion/AccountSettings';
import { observeAccountReturn } from '../motion/accountReturnTest';
import { dispatchPrivateAccountChanged, getPrivateSwrIdentity, setPrivateSwrIdentity } from '../motion/swrCache';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { DesignProjectList } from './DesignProjectList';
import { designClient } from './designClient';
import { OD_SESSION_CHANNEL_NAME, resetOdSessionChannelForTest } from '../motion/odSessionChannel';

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

const account = (id: string) => ({ authenticated: true, user: { id, displayName: id } });
const cards = (title: string) => Response.json({ projects: [{
  id: title, title, scenario: 'prototype', entry: 'index.html', source: 'blank', revision: 'b'.repeat(64),
  createdAt: 1, updatedAt: 1, trashedAt: null, templateId: null, designSystemId: null, versionId: null, versionLabel: null,
}] });

const openProject = vi.fn();

function Shell({ projectId }: { projectId?: string }) {
  useAccountSummary({ recheckOnReturn: true });
  return <I18nProvider>{projectId
    ? <DesignProjectEditor projectId={projectId} onBack={vi.fn()} />
    : <DesignProjectList onOpen={openProject} />}</I18nProvider>;
}

const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
let reads = 0;
let nextList: () => Promise<Response>;

let returnToTab: ReturnType<typeof observeAccountReturn>;
beforeEach(() => {
  returnToTab = observeAccountReturn();
  openProject.mockClear();
  resetAccountSummaryCacheForTest();
  setCachedCloudDisklessMode(true);
  setPrivateSwrIdentity(null);
  request.mockReset().mockResolvedValue(account('first'));
  reads = 0;
  nextList = async () => cards('First card');
  vi.spyOn(designClient, 'detectEditors').mockResolvedValue({ editors: [] });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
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

it.each(['logout', 'switch', 'list failure', 'same owner', 'summary failure'])(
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
    if (outcome === 'summary failure') request.mockRejectedValue(new Error('Offline'));
    else if (outcome === 'logout') request.mockResolvedValue({ authenticated: false });
    else if (outcome !== 'same owner') request.mockResolvedValue(account('second'));
    nextList = async () => outcome === 'list failure' ? new Response(null, { status: 503 }) : cards('Next card');
    await act(async () => {
      if (outcome === 'switch') returnToTab('visibilitychange');
      else returnToTab();
    });
    expect(request.mock.calls.length).toBeGreaterThan(before);
    if (outcome === 'same owner' || outcome === 'summary failure') {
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

it.each(['logout', 'switch'])('drops the previous list on a second tab’s %s', async outcome => {
  await mountList();
  const pending = Promise.withResolvers<Response>();
  nextList = () => pending.promise;
  await act(async () => { Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Trash')!.click(); });
  expect(reads).toBe(2);
  request.mockResolvedValue(outcome === 'logout' ? { authenticated: false } : account('second'));
  nextList = async () => cards('Next card');
  const otherTab = new BroadcastChannel(OD_SESSION_CHANNEL_NAME);
  try {
    await act(async () => {
      otherTab.postMessage({ type: 'od-session-changed', source: 'cloud', reason: outcome });
      await vi.waitFor(() => expect(getPrivateSwrIdentity()).not.toBe('first:default'));
    });
  } finally {
    otherTab.close();
  }
  expect(getPrivateSwrIdentity()).toBe(outcome === 'logout' ? null : 'second:default');
  await act(async () => pending.resolve(cards('Late card')));
  expect(host.textContent).not.toContain('Late card');
  if (outcome === 'switch') expect(host.textContent).toContain('Next card');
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
  const otherTab = new BroadcastChannel(OD_SESSION_CHANNEL_NAME);
  const stale = Promise.withResolvers<unknown>();
  request.mockClear().mockImplementationOnce(() => stale.promise);
  try {
    for (const [index, reason] of ['logout', 'login'].entries()) {
      await act(async () => {
        otherTab.postMessage({ type: 'od-session-changed', source: 'cloud', reason });
        await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(index + 1));
      });
      expect(host.querySelector('article')).toBe(card);
    }
    await act(async () => stale.resolve({ authenticated: false }));
    expect(host.querySelector('article')).toBe(card);
    expect(reads).toBe(1);
  } finally {
    otherTab.close();
  }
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

async function editSource() {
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
  await act(async () => root.render(<Shell projectId={id} />));
  for (const label of ['Code', 'Edit source']) {
    const button = Array.from(host.querySelectorAll('button')).find(item => item.textContent?.includes(label));
    await act(async () => button!.click());
  }
  const editor = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Source editor"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor, 'unsaved source');
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(getPrivateSwrIdentity()).toBeNull();
  return editor;
}

it.each(['', '/studio'])('preserves unsaved source when the first account arrives late on %s/design/projects', async prefix => {
  const summary = Promise.withResolvers<unknown>();
  request.mockReturnValueOnce(summary.promise);
  await onDesignRoute(prefix, id, async () => {
    const editor = await editSource();
    await act(async () => summary.resolve(account('first')));
    expect(getPrivateSwrIdentity()).toBe('first:default');
    expect(host.querySelector('textarea[aria-label="Source editor"]')).toBe(editor);
    expect(editor.value).toBe('unsaved source');
    await act(async () => { setPrivateSwrIdentity({ userId: 'second', workspaceId: 'default' }); });
    expect(editor.isConnected).toBe(false);
  });
});

it('loads projects after signing back in from a verified guest state', async () => {
  await mountList();
  request.mockResolvedValue({ authenticated: false });
  await act(async () => { returnToTab(); });
  expect(host.textContent).not.toContain('First card');
  request.mockResolvedValue(account('second'));
  nextList = async () => cards('Second card');
  await act(async () => { returnToTab(); });
  expect(host.textContent).toContain('Second card');
});

for (const prefix of ['', '/studio']) {
  it.each(['menu', 'rename', 'source'])('retires unverified %s on a session notice at ' + prefix + '/design/projects', async mode => {
    const late = Promise.withResolvers<unknown>();
    request.mockReturnValueOnce(late.promise);
    await onDesignRoute(prefix, mode === 'source' ? id : null, async () => {
      let previous: Element;
      if (mode === 'source') {
        previous = await editSource();
        vi.mocked(designClient.getProject).mockRejectedValue(new Error('Unavailable'));
      } else {
        await mountList(false);
        await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Project actions"]')!.click());
        if (mode === 'rename') {
          const rename = Array.from(document.querySelectorAll<HTMLButtonElement>('.om-design-popover button')).find(btn => btn.textContent === 'Rename');
          await act(async () => rename!.click());
        }
        previous = document.querySelector(mode === 'rename' ? 'article input' : '.om-design-popover')!;
      }
      expect(previous.isConnected).toBe(true);
      const logout = mode === 'rename';
      request.mockResolvedValue(logout ? { authenticated: false } : account('second'));
      nextList = async () => cards('Second card');
      if (prefix) {
        const otherTab = new BroadcastChannel(OD_SESSION_CHANNEL_NAME);
        try {
          const before = request.mock.calls.length;
          await act(async () => {
            otherTab.postMessage({ type: 'od-session-changed', source: 'cloud', reason: logout ? 'logout' : 'switch' });
            await vi.waitFor(() => expect(request.mock.calls.length).toBeGreaterThan(before));
          });
        } finally {
          otherTab.close();
        }
      } else {
        await act(async () => { dispatchPrivateAccountChanged(false); });
      }
      expect(getPrivateSwrIdentity()).toBe(logout ? null : 'second:default');
      await act(async () => late.resolve(account('first')));
      expect(previous.isConnected).toBe(false);
      expect(host.textContent).not.toContain('First card');
      if (mode === 'menu') expect(host.textContent).toContain('Second card');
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
      await act(async () => { returnToTab(); });
      expect(host.textContent).toContain('Second card');
      const count = reads;
      await act(async () => pending.resolve());
      expect(openProject).not.toHaveBeenCalled();
      expect(reads).toBe(count);
    });
  });
}
