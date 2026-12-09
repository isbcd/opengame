// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';

vi.mock('./main', () => { throw new Error('Required Studio module is unavailable'); });
vi.mock('./i18n/localePreference', () => ({ readLocale: () => 'en' }));
vi.mock('./router/initialExplore', () => ({ initialLandingPage: () => null }));
vi.mock('./router/pageImports', () => ({ loadExplorePage: vi.fn(), loadSuperAgentPage: vi.fn() }));

it('replaces the initial loading shell when the required main import rejects', async () => {
  document.body.innerHTML = '<div id="root"><div class="motion-loading" role="status"><span class="motion-loading-mark"></span><span class="motion-loading-label">Loading</span></div></div>';
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await import('./startStudio');
    await vi.waitFor(() => {
      expect(document.querySelector('#root > .motion-loading[role="alert"] a')?.textContent)
        .toBe('Failed to load · Click to reload');
    });
  } finally {
    error.mockRestore();
    document.body.replaceChildren();
  }
});
