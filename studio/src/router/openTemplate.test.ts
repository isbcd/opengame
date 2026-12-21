// @vitest-environment happy-dom
import { createMemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { apiUrl } from '../../../shared/api-paths';
import { isNotFoundSpaPath, isSpaRoutePath } from '../../../shared/spa-routes';
import { createAppRouteObjects } from './createAppRouter';

afterEach(() => { vi.unstubAllGlobals(); });

for (const basename of ['', '/studio']) {
  it.each([
    ['motion', 'openmotion-welcome', '/motion?template=openmotion-welcome', '/templates/openmotion-welcome'],
    ['game', 'ace-archer-3d', '/studios/game?game=ace-archer-3d', '/games/ace-archer-3d/card'],
    ['motion', 'missing', '/404', '/templates/missing'],
    ['other', 'demo', '/404', null],
    ['game', '', '/404', null],
    ['motion', '  ', '/404', null],
    ['motion', '../demo', '/404', null],
  ])(`${basename}/open resolves %s template "%s" once`, async (type, slug, href, endpoint) => {
    const search = '?type=' + type + (slug ? '&slug=' + encodeURIComponent(slug) : '');
    expect(isSpaRoutePath('/open')).toBe(true);
    expect(isNotFoundSpaPath('/open', search)).toBe(!endpoint);
    expect(isNotFoundSpaPath('/open/extra', search)).toBe(true);
    const fetcher = vi.fn(async () => Response.json({ id: slug }, { status: slug === 'missing' ? 404 : 200 }));
    vi.stubGlobal('fetch', fetcher);
    const router = createMemoryRouter(createAppRouteObjects(null), {
      basename: basename || '/',
      initialEntries: [basename + '/open' + search],
    });
    try {
      await vi.waitFor(() => expect(router.state.initialized).toBe(true));
      const { pathname, search: query } = router.state.location;
      expect(pathname + query).toBe(basename + href);
      expect(router.state.historyAction).toBe('REPLACE');
      expect(fetcher).toHaveBeenCalledTimes(endpoint ? 1 : 0);
      if (endpoint) expect(fetcher).toHaveBeenCalledWith(apiUrl(endpoint), expect.anything());
    } finally {
      router.dispose();
    }
  });
}
