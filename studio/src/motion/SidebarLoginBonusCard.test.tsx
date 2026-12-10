/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { SidebarLoginBonusCard } from './SidebarLoginBonusCard';

it('shows the offer after two seconds and remembers a dismissal for seven days across remounts', async () => {
  const day = 24 * 60 * 60 * 1000;
  vi.useFakeTimers();
  window.localStorage.clear();
  const container = document.createElement('div');
  document.body.append(container);
  let root = createRoot(container);
  const offer = {
    enabled: true,
    defaultImageModelId: 'public-flare',
    models: [{ publicModelId: 'public-flare', requestKind: 'image_generations' as const }],
  };
  const render = (oneTapSettled: boolean) => act(async () => root.render(
    <I18nProvider initialLocale="en"><SidebarLoginBonusCard guest offer={offer} oneTapSettled={oneTapSettled} /></I18nProvider>,
  ));
  const card = () => container.querySelector('[data-testid="sidebar-login-bonus-card"]');
  const advance = (time: number) => act(async () => vi.advanceTimersByTimeAsync(time));

  try {
    await render(false);
    await advance(1_999);
    expect(card()).toBeNull();
    await advance(1);
    expect(card()).toBeNull();
    await render(true);
    expect(card()).not.toBeNull();
    await act(async () => card()!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click());
    expect(card()).toBeNull();
    await act(async () => root.unmount());
    root = createRoot(container);
    await render(true);
    await advance(7 * day - 1);
    expect(card()).toBeNull();
    await advance(1);
    expect(card()).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    window.localStorage.clear();
    vi.useRealTimers();
  }
});
