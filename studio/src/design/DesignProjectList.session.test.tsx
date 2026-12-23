// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { resetPublicBaseCache } from '../../../shared/public-base';
import { installPrivateSession, readPrivateView, verifyPrivateSession } from '../motion/privateSession';
import { DesignProjectList } from './DesignProjectList';
import { designClient } from './designClient';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.head.querySelector('meta[name=od-public-base]')?.remove();
  resetPublicBaseCache();
});

it.each([
  ['import', 'first', true], ['create', 'first', true],
  ['import', 'other', false], ['create', 'other', false],
] as const)('opens a completed %s only for the original account after a switch notice (%s)', async (action, next, opens) => {
  document.head.innerHTML = `<meta name="od-public-base" content="/studio" data-origin="${location.origin}"
    data-api="/studio/site-api" data-assets="/studio/assets" data-auth="/studio/auth-api">`;
  resetPublicBaseCache();
  let user = 'first';
  vi.stubGlobal('fetch', async () => Response.json({
    authenticated: true, user: { id: user }, activeWorkspaceId: 'workspace',
  }, { headers: { 'X-Studio-Owner': user } }));
  const verified = vi.fn();
  const dispose = installPrivateSession(verified);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const open = vi.fn();
  const pending = Promise.withResolvers<void>();
  const project = { id: 'project' } as Awaited<ReturnType<typeof designClient.createProject>>['project'];
  vi.spyOn(designClient, 'listProjects').mockResolvedValue({ projects: [] });
  vi.spyOn(designClient, 'detectEditors').mockResolvedValue({ editors: [] });
  const create = vi.spyOn(designClient, 'createProject').mockImplementation(async () => { await pending.promise; return { project }; });
  const upload = vi.spyOn(designClient, 'importZipFile').mockImplementation(async () => { await pending.promise; return { projects: [project] }; });
  try {
    verifyPrivateSession();
    await vi.waitFor(() => expect(verified).toHaveBeenCalledOnce());
    await act(async () => root.render(<DesignProjectList onOpen={open} onCreate={open} />));
    if (action === 'import') {
      const input = host.querySelector<HTMLInputElement>('input[type=file]')!;
      Object.defineProperty(input, 'files', { value: [new File([], 'design.zip')] });
      await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
      expect(upload).toHaveBeenCalledOnce();
    } else {
      await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent === 'New project')!.click(); });
      await act(async () => { document.querySelector<HTMLButtonElement>('.om-design-popover button')!.click(); });
      expect(create).toHaveBeenCalledOnce();
    }
    await act(async () => {
      user = next;
      verifyPrivateSession(true);
      expect(readPrivateView().masked).toBe(true);
      await vi.waitFor(() => expect(readPrivateView().masked).toBe(false));
      pending.resolve();
    });
    if (opens) expect(open).toHaveBeenCalledExactlyOnceWith(project.id);
    else expect(open).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    dispose();
  }
});
