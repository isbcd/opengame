// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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

import { ImagePerksLine } from './imageTouchpoints';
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

function render(node: React.ReactNode) {
  act(() => root.render(<I18nProvider initialLocale="en">{node}</I18nProvider>));
}

it('ig_04 shows the sign-in perk to guests and starts sign-in under one entry', async () => {
  accountState.current = { state: 'signed-out' };
  render(<ImagePerksLine studioId="image" />);
  await flush();
  const button = container.querySelector<HTMLButtonElement>('[data-testid="image-guest-perks"]')!;
  expect(button.textContent).toContain('Sign in to generate 100 Nano images free');
  expect(button.textContent).not.toContain('HappyWan');
  expect(button.textContent).not.toContain('off');
  const view = calls().find(call => call.event === 'surface_view' && call.touchpoint_id === 'ig_04')!;
  expect(view).toMatchObject({ element: 'sign_in', hook_id: 'studio_generate', plan_tier: 'guest', modality: 'image' });

  act(() => button.click());
  await flush();
  const click = calls().find(call => call.event === 'ui_click' && call.touchpoint_id === 'ig_04')!;
  expect(click).toMatchObject({ element: 'sign_in', destination: 'sign_in', entry_id: view.entry_id });
  expect(gatewayRequest).toHaveBeenCalledWith('settings/account/login', 'POST', expect.objectContaining({ hookId: 'studio_generate', entryId: view.entry_id, modality: 'image', studioId: 'image' }));
});

it('ig_04 offers the annual discount to signed-in non-annual accounts and opens the console plans page', async () => {
  accountState.current = { state: 'signed-in', plan: 'free' };
  accountState.campaign = true;
  render(<ImagePerksLine studioId="image" />);
  await flush();
  expect(container.querySelector('[data-testid="image-guest-perks"]')).toBeNull();
  const link = container.querySelector<HTMLAnchorElement>('[data-testid="image-annual-offer"]')!;
  expect(link.textContent).toContain('Year-End: up to 60% off annual plans');
  expect(link.textContent).not.toContain('Nano');
  const view = calls().find(call => call.event === 'surface_view' && call.touchpoint_id === 'ig_04')!;
  expect(view).toMatchObject({ element: 'upgrade', hook_id: 'header_pricing', plan_tier: 'free', billing_cycle: 'yearly' });
  act(() => link.click());
  await flush();
  expect(calls().find(call => call.event === 'ui_click' && call.touchpoint_id === 'ig_04')).toMatchObject({ element: 'open_pricing', entry_id: view.entry_id, destination: 'amr_plans' });
  expect(routeUpgradeClick).toHaveBeenCalledWith(expect.anything(), 'openmotion_header_pricing', view.entry_id, expect.objectContaining({ context: { studioId: 'image', modality: 'image' } }));
});

it('ig_04 stays hidden for annual subscribers', async () => {
  accountState.current = { state: 'signed-in', plan: 'pro', billingInterval: 'year' };
  render(<ImagePerksLine />);
  await flush();
  expect(container.querySelector('.om-image-guest-perks')).toBeNull();
  expect(calls()).toEqual([]);
});

it('keeps the perk list and its counts in one config', async () => {
  const { SIGN_IN_FREE_MODEL_CONFIG, SIGN_IN_NANO_IMAGES, SIGN_IN_HAPPYWAN_VIDEOS, SIGN_UP_CREDIT, hasLiveSignInPerk, isLiveSignInFreeLabel, isSignInNanoLabel } = await import('./signInPerks');
  expect(SIGN_IN_FREE_MODELS).toEqual(['Nano Banana 3 Lite', 'GPT Image 2.6 Flare', 'Seedream 5.0 Flash', 'HappyWan Lite']);
  expect(SIGN_IN_FREE_MODEL_CONFIG.filter(perk => perk.status === 'pending')).toEqual([]);
  expect([SIGN_IN_NANO_IMAGES, SIGN_IN_HAPPYWAN_VIDEOS]).toEqual([100, 10]);
  expect(isLiveSignInFreeLabel('Nano Banana 3 Lite', 'image')).toBe(true);
  expect(isLiveSignInFreeLabel('Nano Banana 3', 'image')).toBe(false);
  expect(isLiveSignInFreeLabel('HappyWan Lite', 'video')).toBe(true);
  expect(hasLiveSignInPerk('both')).toBe(true);
  expect(isSignInNanoLabel('nano-banana-3-lite')).toBe(true);
  expect(isSignInNanoLabel('Nano Banana 3')).toBe(false);
  expect(isSignInNanoLabel('Seedream 5.0 Flash')).toBe(false);
  expect(SIGN_UP_CREDIT).toBeNull();
});
