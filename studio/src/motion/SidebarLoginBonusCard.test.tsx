// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { SidebarLoginBonusCard } from './SidebarLoginBonusCard';
import { useSignupGrantOffer } from './useSignupGrantOffer';

vi.mock('./useSignupGrantOffer', () => ({ useSignupGrantOffer: vi.fn() }));
vi.mock('./pageTracking', () => ({ reportEntitlementGateView: vi.fn() }));
vi.mock('./accountLogin', () => ({ startSignupGrantLogin: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('waits for higher-priority prompts and only names configured image families', () => {
  vi.useFakeTimers();
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = (settled: boolean, ids: string[], guest = true) => {
    vi.mocked(useSignupGrantOffer).mockReturnValue({
      enabled: true, defaultImageModelId: ids[0] ?? null,
      models: ids.map(modelId => ({ publicModelId: modelId, modelId, requestKind: 'image_generations' })),
    });
    act(() => root.render(<I18nProvider initialLocale="en">
      <SidebarLoginBonusCard guest={guest} oneTapSettled={settled} page="explore" />
    </I18nProvider>));
  };
  const ids = ['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst', 'seedream-5.5'];
  try {
    render(false, ids);
    act(() => { vi.advanceTimersByTime(3000); });
    expect(host.textContent).toBe('');
    render(true, ids);
    expect(host.textContent).toContain('Supports GPT Image 2.6 / Seedream');
    render(false, ids);
    expect(host.textContent).toBe('');
    render(true, ['seedream-5.0-flash']);
    expect(host.textContent).toContain('Supports Seedream');
    expect(host.textContent).not.toContain('GPT Image');
    render(true, ['another-model']);
    expect(host.textContent).not.toContain('Supports');
    expect(host.textContent).toContain('Go to sign in');
    render(true, ids, false);
    expect(host.textContent).toBe('');
  } finally {
    act(() => root.unmount());
  }
});
