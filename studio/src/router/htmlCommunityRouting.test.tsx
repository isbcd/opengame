// @vitest-environment happy-dom
import { matchRoutes } from 'react-router';
import { expect, it, vi } from 'vitest';
import { readWorkspacePage } from '../motion/workspacePageRouting';
import { createAppRouteObjects } from './createAppRouter';

const defaultEnabled = true;

it.each([true, false, undefined])('matches direct community destinations when enabled is %s', setting => {
  const enabled = setting ?? defaultEnabled;
  const runtime = document.createElement('meta');
  runtime.content = 'cloud-diskless';
  if (enabled === false) runtime.dataset.htmlCommunityDisabled = '1';
  if (enabled === false) vi.stubEnv('HTML_COMMUNITY_ENABLED', 'true');
  if (setting !== undefined) document.head.append(runtime);
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  try {
    const routes = createAppRouteObjects(null);
    for (const path of ['/html-explore', '/zh/html-explore/orbit', '/html', '/ja/html/category/games', '/profile', '/profile/links']) {
      const matched = matchRoutes(routes, path)?.at(-1)?.route.handle;
      const id = path.startsWith('/profile') ? 'profile' : 'html-community';
      expect(matched?.id, path).toBe(enabled ? id : 'not-found');
      const page = readWorkspacePage('', '', path);
      expect(page.notFound, path).toBe(!enabled);
      expect(Boolean(page.htmlCommunity || page.profile)).toBe(Boolean(enabled));
    }
    expect(readWorkspacePage('?page=profile', '', '/').notFound).toBe(!enabled);
    expect(readWorkspacePage('?page=html', '', '/').notFound).toBe(!enabled);
    expect(readWorkspacePage('', '', '/account').notFound).toBe(false);
    expect(readWorkspacePage('', '', '/settings/profile').notFound).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
    runtime.remove();
    vi.unstubAllEnvs();
  }
});

it.each([
  [undefined, defaultEnabled], ['', false], ['invalid', false], ['false', false], ['true', true], [' ON ', true],
] as const)('uses the standalone build flag %s only without a runtime setting', (value, enabled) => {
  vi.stubEnv('HTML_COMMUNITY_ENABLED', value);
  try {
    expect(readWorkspacePage('', '', '/html-explore').notFound).toBe(!enabled);
  } finally {
    vi.unstubAllEnvs();
  }
});
