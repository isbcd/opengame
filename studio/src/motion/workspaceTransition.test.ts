// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { installWorkspaceWriteGuard, markWorkspaceUncertain, WORKSPACE_TRANSITION } from './workspaceTransition';

it('rejects pending mutations at dispatch without replaying them under the next scope', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}));
  vi.stubGlobal('fetch', transport);
  const restore = installWorkspaceWriteGuard();
  try {
    const upload = new XMLHttpRequest();
    upload.open('PUT', '/studio/motion-api/assets');
    localStorage.setItem(WORKSPACE_TRANSITION, 'other-tab');
    expect(() => upload.send()).toThrow();
    const path = '/studio/_api/site/cloud-api/super-agent/chats';
    expect((await window.fetch(path, { method: 'POST' })).status).toBe(409);
    localStorage.removeItem(WORKSPACE_TRANSITION);
    markWorkspaceUncertain(true);
    expect((await window.fetch(new Request(location.origin + '/motion-api/projects', { method: 'DELETE' }))).status).toBe(409);
    expect(transport).not.toHaveBeenCalled();
    await window.fetch('/auth/logout', { method: 'POST' });
    await window.fetch('/auth/me');
    await window.fetch('/motion-api/account/workspaces/sync', { method: 'POST' });
    markWorkspaceUncertain(false);
    expect(transport).toHaveBeenCalledTimes(3);
    await window.fetch(path, { method: 'POST' });
    expect(transport).toHaveBeenCalledTimes(4);
  } finally {
    localStorage.removeItem(WORKSPACE_TRANSITION);
    markWorkspaceUncertain(false);
    restore();
    vi.unstubAllGlobals();
  }
});
