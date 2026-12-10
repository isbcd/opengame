// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Model } from '../../../shared/gateway';
import { I18nProvider } from '../i18n/I18n';

const accountState = vi.hoisted(() => ({ current: null as null | Record<string, unknown>, campaign: false }));
vi.mock('./tracking', () => ({ trackMotion: vi.fn(async () => 'queued') }));
vi.mock('./AccountSettings', () => ({ useLastAccountSummary: () => accountState.current }));
vi.mock('./campaignAttribution', async importOriginal => ({
  ...(await importOriginal<typeof import('./campaignAttribution')>()),
  useBlackFridayActive: () => accountState.campaign,
}));
vi.mock('./monetization/monetizationGateBus', () => ({ openResolutionGate: vi.fn() }));

import { GuestPerksLine, HighResUpgradeHint, freeAfterSignInModelNames, useGuestSignInHandler } from './imageTouchpoints';
import { openResolutionGate } from './monetization/monetizationGateBus';
import { trackMotion } from './tracking';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.mocked(trackMotion).mockClear();
  vi.mocked(openResolutionGate).mockClear();
  accountState.current = null;
  accountState.campaign = false;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const flush = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); await new Promise(resolve => setTimeout(resolve, 0)); });
const calls = () => vi.mocked(trackMotion).mock.calls.map(([event, props]) => ({ event, ...(props as Record<string, unknown>) }));

const imageModel = (modelId: string, label: string): Model => ({ id: `account:${modelId}`, provider: 'account', modelId, label, modality: 'image' } as Model);
const models = [
  imageModel('gpt-image-2.6-flare', 'GPT Image 2.6 Flare'),
  imageModel('nano-banana-3', 'Nano Banana 3'),
  imageModel('seedream-5.0-flash', 'Seedream 5.0 Flash'),
];

function render(node: React.ReactNode) {
  act(() => root.render(<I18nProvider initialLocale="en">{node}</I18nProvider>));
}

it('lists only the image models a signed-in Free account can use', () => {
  expect(freeAfterSignInModelNames(models)).toEqual(['GPT Image 2.6 Flare', 'Seedream 5.0 Flash']);
  expect(freeAfterSignInModelNames([imageModel('nano-banana-3', 'Nano Banana 3')])).toEqual([]);
});

it('ig_04 shows the sign-in perk to guests and hands sign-in to the composer card under one entry', async () => {
  accountState.current = { state: 'signed-out' };
  const handler = vi.fn();
  function Host() { useGuestSignInHandler(handler); return <GuestPerksLine models={models} studioId="image" />; }
  render(<Host />);
  await flush();
  const button = container.querySelector<HTMLButtonElement>('[data-testid="image-guest-perks"]')!;
  expect(button.textContent).toContain('GPT Image 2.6 Flare · Seedream 5.0 Flash');
  const view = calls().find(call => call.event === 'surface_view' && call.touchpoint_id === 'ig_04')!;
  expect(view).toMatchObject({ element: 'sign_in', hook_id: 'studio_generate', plan_tier: 'guest', modality: 'image' });

  act(() => button.click());
  await flush();
  const click = calls().find(call => call.event === 'ui_click' && call.touchpoint_id === 'ig_04')!;
  expect(click).toMatchObject({ element: 'sign_in', destination: 'sign_in', entry_id: view.entry_id });
  expect(handler).toHaveBeenCalledWith(expect.objectContaining({ hookId: 'studio_generate', entryId: view.entry_id }));
});

it('ig_04 stays hidden for signed-in accounts', async () => {
  accountState.current = { state: 'signed-in', plan: 'free' };
  render(<GuestPerksLine models={models} />);
  await flush();
  expect(container.querySelector('[data-testid="image-guest-perks"]')).toBeNull();
  expect(calls()).toEqual([]);
});

it('ig_06 nudges Free/Go/Plus to the unified resolution gate and hides for Pro and above', async () => {
  accountState.current = { state: 'signed-in', plan: 'plus', billingInterval: 'month' };
  render(<HighResUpgradeHint studioId="image" />);
  await flush();
  const button = container.querySelector<HTMLButtonElement>('[data-testid="image-high-res-hint"]')!;
  expect(button.textContent).toContain('Upgrade to Pro for 2K / 4K output');
  const view = calls().find(call => call.event === 'surface_view' && call.touchpoint_id === 'ig_06')!;
  expect(view).toMatchObject({ area: 'asset_detail', element: 'upgrade', plan_tier: 'plus', plan_tier_target: 'pro', hook_id: 'studio_res_gate' });

  act(() => button.click());
  await flush();
  const click = calls().find(call => call.event === 'ui_click' && call.touchpoint_id === 'ig_06')!;
  expect(click).toMatchObject({ element: 'open_upgrade', entry_id: view.entry_id });
  expect(openResolutionGate).toHaveBeenCalledWith(expect.objectContaining({ entryId: view.entry_id, modality: 'image', resolutionLabel: '2K / 4K' }));

  for (const plan of ['pro', 'max', 'ultra']) {
    accountState.current = { state: 'signed-in', plan };
    render(<HighResUpgradeHint key={plan} />);
    await flush();
    expect(container.querySelector('[data-testid="image-high-res-hint"]')).toBeNull();
  }
});

it('ig_06 uses the Year-End wording and campaign id while the campaign runs', async () => {
  accountState.current = { state: 'signed-in', plan: 'free' };
  accountState.campaign = true;
  render(<HighResUpgradeHint />);
  await flush();
  expect(container.textContent).toContain('Year-End 60% off · Unlock 2K / 4K');
  expect(calls().find(call => call.touchpoint_id === 'ig_06')).toMatchObject({ campaign_id: 'year_end_2026' });
});
