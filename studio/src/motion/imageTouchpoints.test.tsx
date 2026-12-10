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
vi.mock('./upgradeRouting', () => ({
  routeUpgradeClick: vi.fn((event: { preventDefault: () => void }, _source: string, _entry: string, options: { report?: (destination: string) => void }) => {
    event.preventDefault();
    options.report?.('amr_plans');
  }),
}));
vi.mock('./gatewayClient', () => ({ gatewayRequest: vi.fn(async () => ({ state: 'authorizing' })) }));

import { GuestPerksLine, HighResUpgradeHint, freeAfterSignInModelNames, useGuestSignInHandler } from './imageTouchpoints';
import { gatewayRequest } from './gatewayClient';
import { SIGN_IN_FREE_MODELS } from './signInPerks';
import { routeUpgradeClick } from './upgradeRouting';
import { trackMotion } from './tracking';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.mocked(trackMotion).mockClear();
  vi.mocked(routeUpgradeClick).mockClear();
  vi.mocked(gatewayRequest).mockClear();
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

it('ig_04 starts sign-in directly with its entry when no composer card is mounted', async () => {
  accountState.current = { state: 'signed-out' };
  render(<GuestPerksLine models={models} />);
  await flush();
  const view = calls().find(call => call.event === 'surface_view' && call.touchpoint_id === 'ig_04')!;
  act(() => container.querySelector<HTMLButtonElement>('[data-testid="image-guest-perks"]')!.click());
  await flush();
  expect(gatewayRequest).toHaveBeenCalledWith('settings/account/login', 'POST', expect.objectContaining({ hookId: 'studio_generate', entryId: view.entry_id }));
});

it('ig_08 shows the known free models on Explore for guests', async () => {
  accountState.current = { state: 'signed-out' };
  render(<GuestPerksLine touchpoint="ig_08" page="explore" names={SIGN_IN_FREE_MODELS} />);
  await flush();
  expect(container.querySelector('[data-testid="explore-guest-perks"]')?.textContent).toContain(SIGN_IN_FREE_MODELS.join(' · '));
  expect(calls().find(call => call.touchpoint_id === 'ig_08')).toMatchObject({ event: 'surface_view', page_name: 'explore', area: 'explore_spotlight', element: 'sign_in', plan_tier: 'guest' });
});

it('ig_06 sends Free/Go/Plus to the console plans page and hides for Pro and above', async () => {
  accountState.current = { state: 'signed-in', plan: 'plus', billingInterval: 'month' };
  render(<HighResUpgradeHint studioId="image" />);
  await flush();
  const button = container.querySelector<HTMLAnchorElement>('[data-testid="image-high-res-hint"]')!;
  expect(button.textContent).toContain('Upgrade to Pro for 2K / 4K output');
  const view = calls().find(call => call.event === 'surface_view' && call.touchpoint_id === 'ig_06')!;
  expect(view).toMatchObject({ area: 'asset_detail', element: 'upgrade', plan_tier: 'plus', plan_tier_target: 'pro', hook_id: 'studio_res_gate' });

  expect(button.getAttribute('href')).toContain('od_entry_source=studio_res_gate');
  act(() => button.click());
  await flush();
  const click = calls().find(call => call.event === 'ui_click' && call.touchpoint_id === 'ig_06')!;
  expect(click).toMatchObject({ element: 'open_upgrade', entry_id: view.entry_id, destination: 'amr_plans' });
  expect(routeUpgradeClick).toHaveBeenCalledWith(expect.anything(), 'opengame_resolution_gate', view.entry_id, expect.objectContaining({ context: { studioId: 'image', modality: 'image' } }));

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

it('ig_01 keeps the card entry from exposure through the sign-in click', async () => {
  const { reportOfferClick } = await import('./offerTracking');
  const entryId = '0b7a1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d';
  const visit = { fields: { page_name: 'creative_studio' as const, area: 'asset_create' as const, offer_visit_id: '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f', entry_id: entryId, touchpoint_id: 'ig_01' as const }, seen: new Set<never>() };
  const attribution = reportOfferClick(visit as never, 'sign_in');
  expect(attribution).toEqual({ hookId: 'studio_generate', entryId });
  await flush();
  expect(calls().find(call => call.event === 'ui_click')).toMatchObject({ element: 'sign_in', touchpoint_id: 'ig_01', entry_id: entryId });
});

it('shows only live sign-in perks; pending ones wait for a one-line switch', async () => {
  const { SIGN_IN_FREE_MODEL_CONFIG, SIGN_UP_CREDIT, isLiveSignInFreeLabel } = await import('./signInPerks');
  expect(SIGN_IN_FREE_MODELS).toEqual(['GPT Image 2.6 Flare', 'Seedream 5.0 Flash']);
  expect(SIGN_IN_FREE_MODEL_CONFIG.filter(perk => perk.status === 'pending').map(perk => perk.name)).toEqual(['Nano Banana 3 Lite', 'HappyWan Lite']);
  expect(isLiveSignInFreeLabel('Nano Banana 3 Lite', 'image')).toBe(false);
  expect(isLiveSignInFreeLabel('Seedream 5.0 Flash', 'image')).toBe(true);
  expect(SIGN_UP_CREDIT).toBeNull();
});
