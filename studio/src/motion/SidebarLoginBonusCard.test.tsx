// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { currentProductId } from '../../../shared/product-identity';
import { safeLocalStorage } from '../utils/safeStorage';
import { I18nProvider } from '../i18n/I18n';
import { ImageMegaMenu } from './ImageMegaMenu';
import { startSignupGrantLogin } from './accountLogin';
import { SidebarLoginBonusCard } from './SidebarLoginBonusCard';
import { useSignupGrantOffer } from './useSignupGrantOffer';

vi.mock('./AccountSettings', () => ({ useAccountSummary: () => ({ account: { state: 'signed-out' } }) }));
vi.mock('./entitlementModalBus', () => ({ useCloudWebMode: () => true, isCloudWebMode: () => true }));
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
  const render = (settled: boolean, ids: string[], guest = true, enabled = true) => {
    vi.mocked(useSignupGrantOffer).mockReturnValue({
      enabled, defaultImageModelId: ids[0] ?? null,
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
    render(true, ids, true, false);
    expect(host.textContent).toBe('');
    render(true, ids, false);
    expect(host.textContent).toBe('');
  } finally {
    act(() => root.unmount());
  }
});

it('keeps the dismiss button out of the card layout and hides the offer on click', () => {
  vi.useFakeTimers();
  const host = document.createElement('div');
  const root = createRoot(host);
  vi.mocked(useSignupGrantOffer).mockReturnValue({
    enabled: true, defaultImageModelId: 'image',
    models: [{ publicModelId: 'image', modelId: 'seedream-5.5', requestKind: 'image_generations' }],
  });
  try {
    act(() => root.render(<I18nProvider initialLocale="en">
      <SidebarLoginBonusCard guest oneTapSettled page="explore" />
    </I18nProvider>));
    act(() => { vi.advanceTimersByTime(3000); });
    const dismiss = host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!;
    const css = readFileSync(resolve(import.meta.dirname, './SidebarLoginBonusCard.module.css'), 'utf8');
    const rule = css.match(/\.dismiss\s*\{([^}]+)\}/)?.[1] ?? '';
    expect(rule).toContain('position: absolute');
    expect(rule).toContain('inset-block-start:');
    expect(rule).toContain('inset-inline-end:');
    act(() => dismiss.click());
    expect(host.querySelector('[data-testid="sidebar-login-bonus-card"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    safeLocalStorage()?.removeItem(`${currentProductId()}:signup-grant-card-dismissed-until`);
  }
});

it('uses only configured models in the guest image menu and removes the entry when disabled', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = (enabled: boolean) => {
    vi.mocked(useSignupGrantOffer).mockReturnValue({
      enabled, defaultImageModelId: 'seedream-5.5',
      models: [{ publicModelId: 'seedream-5.5', modelId: 'seedream-5.5', requestKind: 'image_generations' }],
    });
    act(() => root.render(<I18nProvider initialLocale="en">
      <ImageMegaMenu destination={null} onNavigate={vi.fn()} />
    </I18nProvider>));
  };
  try {
    render(true);
    const banner = host.querySelector('.om-image-mega-bonus')!;
    expect(banner.textContent).toContain('Supports Seedream');
    expect(banner.textContent).not.toContain('GPT Image');
    expect(host.querySelectorAll('[data-tone="free"]')).toHaveLength(1);
    act(() => banner.querySelector('button')!.click());
    expect(startSignupGrantLogin).toHaveBeenCalledExactlyOnceWith('header_signin', 'explore');
    render(false);
    expect(host.querySelector('.om-image-mega-bonus')).toBeNull();
    expect(host.querySelector('[data-tone="free"]')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it('uses shared campaign materials for both guest sign-in surfaces', () => {
  for (const [file, material] of [
    ['./SidebarLoginBonusCard.module.css', 'card'],
    ['./signupGrant.css', 'compact'],
  ]) {
    const css = readFileSync(resolve(import.meta.dirname, file), 'utf8');
    for (const token of [`${material}-background`, `${material}-box-shadow`, 'action', 'action-hover', 'action-active', 'focus-ring']) {
      expect(css).toContain(`var(--motion-campaign-${token})`);
    }
  }
});

it('uses shared campaign materials for the subscription bonus strip and its interaction states', () => {
  const css = readFileSync(resolve(import.meta.dirname, 'signupGrant.css'), 'utf8');
  const materials = readFileSync(resolve(import.meta.dirname, '../../../packages/design-system/material.css'), 'utf8');
  const strip = css.match(/[^{}]*\.om-account-bonus-[^{}]+\{[^}]*\}/g)?.join('\n') ?? '';
  expect(strip).not.toMatch(/gradient\(|color-mix\(|data-theme/);
  for (const role of ['background', 'hover-background', 'focus-shadow', 'accent']) {
    const token = `--motion-campaign-strip-${role}`;
    expect(materials).toContain(`${token}:`);
    expect(strip).toContain(`var(${token})`);
  }
});
