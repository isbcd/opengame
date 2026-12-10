// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { preloadAllLocales } from '../i18n/messages';
import { studioEvents } from '../../../tracking/events.ts';
import { validProperties } from '../../../tracking/core.ts';
import { BLACK_FRIDAY_ENDS_AT } from './campaignAttribution';
import {
  HappyWanGeneratingOffer, HappyWanHubOffer, HappyWanParamsOffer, HappyWanResultOffer, happyWanBeyondLite,
  canSwitchToAnnual, happyWanAudience, happyWanUpgradeOptions, isHappyWanModel, useHappyWanCardOffer,
} from './HappyWanOffer';
import { trackMotion } from './tracking';
import { routeUpgradeClick } from './upgradeRouting';

vi.mock('./tracking', () => ({ trackMotion: vi.fn(async () => 'queued') }));
vi.mock('./upgradeRouting', () => ({
  routeUpgradeClick: vi.fn((event: Event, _source: string, _entryId: string, options: { report: (destination: string) => void }) => {
    event.preventDefault();
    options.report('amr_plans');
  }),
}));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

const account = (value: Record<string, unknown>) => vi.stubGlobal('fetch', vi.fn(async () => Response.json(value)));
const GUEST = { state: 'signed-out' };
const FREE = { state: 'signed-in', plan: 'free' };
const PLUS_MONTHLY = { state: 'signed-in', plan: 'plus', billingInterval: 'month' };
const PRO_ANNUAL = { state: 'signed-in', plan: 'pro', billingInterval: 'year' };

beforeEach(async () => {
  localStorage.clear();
  await preloadAllLocales();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2026-12-15T12:00:00+08:00'));
  vi.mocked(trackMotion).mockClear();
  vi.mocked(routeUpgradeClick).mockClear();
  account(GUEST);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const render = async (node: ReactNode, locale: 'zh-CN' | 'en' = 'en') => {
  await act(async () => {
    root.render(<I18nProvider initialLocale={locale}>{node}</I18nProvider>);
  });
  await act(async () => { await Promise.resolve(); });
};

const calls = () => vi.mocked(trackMotion).mock.calls as Array<[string, Record<string, unknown>]>;
const expectValid = () => {
  for (const [name, props] of calls()) expect(validProperties(studioEvents, name, props), `${name} ${JSON.stringify(props)}`).toBe(true);
};
const clickCta = async () => {
  const link = container.querySelector('a') as HTMLAnchorElement;
  await act(async () => { link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
};

it('recognises HappyWan ids and labels, Lite included', () => {
  expect(isHappyWanModel('account:happywan')).toBe(true);
  expect(isHappyWanModel(undefined, 'HappyWan Lite')).toBe(true);
  expect(isHappyWanModel('account:wan-2.7', 'Wan 2.7')).toBe(false);
});

it('names only the options HappyWan Lite cannot make', () => {
  const t = (key: string, values?: Record<string, string | number>) => key.replace(/\{(\w+)\}/g, (_, name) => String(values?.[name] ?? ''));
  expect(happyWanUpgradeOptions({ resolution: '480p', duration: 5, ratio: '16:9', references: 1 }, t)).toEqual([]);
  expect(happyWanUpgradeOptions({ ratio: 'adaptive' }, t)).toEqual([]);
  expect(happyWanUpgradeOptions({ resolution: '1080p', duration: 30, ratio: '21:9', references: 3 }, t))
    .toEqual(['21:9', '1080p', '30s', '3 references']);
  expect(happyWanUpgradeOptions({ duration: -1 }, t)).toEqual(['Auto length']);
});

it('sorts viewers into guest, plans without video, and plans that can switch to annual', () => {
  expect(happyWanAudience({ state: 'signed-out' } as never).audience).toBe('guest');
  expect(happyWanAudience({ state: 'signed-in', plan: 'go' } as never).audience).toBe('needs_plus');
  expect(canSwitchToAnnual(happyWanAudience({ state: 'signed-in', plan: 'plus', billingInterval: 'month' } as never))).toBe(true);
  expect(canSwitchToAnnual(happyWanAudience({ state: 'signed-in', plan: 'pro', billingInterval: 'year' } as never))).toBe(false);
  expect(canSwitchToAnnual(happyWanAudience({ state: 'signed-in', plan: 'ultra', billingInterval: 'month' } as never))).toBe(true);
  expect(canSwitchToAnnual(happyWanAudience({ state: 'signed-in', plan: 'ultra' } as never))).toBe(false);
});

it('hw_02: the hub shows capabilities and a plan offer per account, with exposure, click and plans-dialog landing joined by entry', async () => {
  account(FREE);
  await render(<HappyWanHubOffer />, 'zh-CN');
  const hub = container.querySelector('[data-testid="happywan-hub-offer"]')!;
  expect(hub.textContent).toContain('最高 1080p');
  expect(hub.textContent).toContain('最多 5 张参考图');
  expect(hub.textContent).toContain('HappyWan 需 Plus 及以上 · 年终年付低至 4 折');
  await clickCta();
  expectValid();
  const [view] = calls().filter(([name]) => name === 'surface_view');
  const [click] = calls().filter(([name]) => name === 'ui_click');
  expect(view[1]).toMatchObject({ page_name: 'model_hub', area: 'model_offer', touchpoint_id: 'hw_02', offer_variant: 'needs_plus', hook_id: 'happywan_hub', hub_id: 'happywan' });
  expect(click[1]).toMatchObject({ area: 'model_offer', element: 'open_upgrade', touchpoint_id: 'hw_02', destination: 'amr_plans', entry_id: view[1].entry_id });
  expect(vi.mocked(routeUpgradeClick).mock.calls[0][1]).toBe('opengame_happywan_hub');
});

it('hw_02: guests are asked to view plans, monthly Plus to switch to annual, and annual Pro sees capabilities only', async () => {
  account(GUEST);
  await render(<HappyWanHubOffer key="guest" />);
  expect(container.textContent).toContain('HappyWan runs on Plus and above');
  expect(container.querySelector('[data-variant="sign_in_first"]')).toBeTruthy();

  account(PLUS_MONTHLY);
  await render(<HappyWanHubOffer key="plus" />);
  expect(container.textContent).toContain('Switch to annual: HappyWan up to 365 days unlimited');

  account(PRO_ANNUAL);
  await render(<HappyWanHubOffer key="pro" />);
  expect(container.textContent).toContain('Up to 1080p');
  expect(container.querySelector('[role="note"]')).toBeNull();
});

it('hw_02: outside Year-End a monthly plan sees no annual offer and Free sees no discount', async () => {
  vi.setSystemTime(BLACK_FRIDAY_ENDS_AT + 60_000);
  account(PLUS_MONTHLY);
  await render(<HappyWanHubOffer key="plus" />);
  expect(container.querySelector('[role="note"]')).toBeNull();
  account(FREE);
  await render(<HappyWanHubOffer key="free" />);
  expect(container.textContent).toContain('HappyWan needs Plus or above');
  expect(container.textContent).not.toContain('60%');
});

it('hw_04: only Plus sees the high-speed queue offer while a HappyWan job runs', async () => {
  account(PLUS_MONTHLY);
  await render(<HappyWanGeneratingOffer key="plus" studioId="cinema" />);
  expect(container.textContent).toContain('Pro and above use the high-speed queue');
  await clickCta();
  expectValid();
  expect(calls().find(([name]) => name === 'surface_view')?.[1]).toMatchObject({ touchpoint_id: 'hw_04', offer_variant: 'high_speed_queue', plan_tier_target: 'pro' });

  account(PRO_ANNUAL);
  await render(<HappyWanGeneratingOffer key="pro" studioId="cinema" />);
  expect(container.querySelector('[role="note"]')).toBeNull();
});

it('hw_05: a finished HappyWan video offers annual during Year-End to plans not yet annual', async () => {
  account(PLUS_MONTHLY);
  await render(<HappyWanResultOffer key="plus" studioId="cinema" />);
  expect(container.textContent).toContain('Year-End annual: HappyWan up to 365 days unlimited');
  await clickCta();
  expectValid();
  expect(calls().find(([name]) => name === 'ui_click')?.[1]).toMatchObject({ touchpoint_id: 'hw_05', billing_cycle: 'yearly', hook_id: 'happywan_result' });

  account(PRO_ANNUAL);
  await render(<HappyWanResultOffer key="pro" studioId="cinema" />);
  expect(container.querySelector('[role="note"]')).toBeNull();
});

it('hw_01: the Explore card chip adds its fields to the card exposure and click, which keep the card entry', async () => {
  let offer: ReturnType<typeof useHappyWanCardOffer> | undefined;
  function Probe() {
    offer = useHappyWanCardOffer();
    return null;
  }
  account(FREE);
  await render(<Probe />);
  expect(offer?.show).toBe(true);
  expect(offer?.fields).toMatchObject({ touchpoint_id: 'hw_01', hook_id: 'happywan_card', offer_variant: 'go_annual' });
  expect(offer?.fields).not.toHaveProperty('entry_id');
  // The chip has no exposure of its own; the card's carries its fields under the card's entry.
  expect(calls().filter(([name]) => name === 'surface_view')).toHaveLength(0);
  const entry = '6f1c5ad2-8a40-4b0e-9a33-1b2c3d4e5f60';
  expect(validProperties(studioEvents, 'surface_view', { page_name: 'explore', area: 'explore_featured', element: 'card', hub_id: 'happywan', entry_id: entry, ...offer?.fields })).toBe(true);
  expect(validProperties(studioEvents, 'ui_click', { page_name: 'explore', area: 'explore_featured', element: 'open_studio', hub_id: 'happywan', nav_target: 'model-hub', entry_id: entry, ...offer?.fields })).toBe(true);

  account(PRO_ANNUAL);
  await render(<Probe key="annual" />);
  expect(offer?.show).toBe(false);
  expect(offer?.fields).toBeUndefined();
});

it('hw_04: a follower owned by the history receives the clicked entry, so checkout return survives the job finishing', async () => {
  const follower = vi.fn();
  account(PLUS_MONTHLY);
  await render(<HappyWanGeneratingOffer studioId="cinema" checkoutReturn={follower} />);
  await clickCta();
  const click = calls().find(([name]) => name === 'ui_click')?.[1];
  expect(follower).toHaveBeenCalledWith(click?.entry_id);
});

it('hw_07: marks only the options HappyWan Lite cannot make', () => {
  expect(happyWanBeyondLite('resolution', '480p')).toBe(false);
  expect(happyWanBeyondLite('resolution', '1080p')).toBe(true);
  expect(happyWanBeyondLite('duration', 5)).toBe(false);
  expect(happyWanBeyondLite('duration', 30)).toBe(true);
  expect(happyWanBeyondLite('duration', -1)).toBe(true);
  expect(happyWanBeyondLite('aspect_ratio', '9:16')).toBe(false);
  expect(happyWanBeyondLite('aspect_ratio', '21:9')).toBe(true);
  expect(happyWanBeyondLite('aspect_ratio', 'adaptive')).toBe(false);
  expect(happyWanBeyondLite('seed', 1)).toBe(false);
});

it('hw_07: the parameter line speaks to guests and plans without video, and its click hands its entry to the follower', async () => {
  const follower = vi.fn();
  account(FREE);
  await render(<HappyWanParamsOffer key="free" studioId="cinema" checkoutReturn={follower} />);
  expect(container.textContent).toContain('Plus and above unlock HappyWan 1080p, 30s and 7 aspect ratios');
  await clickCta();
  expectValid();
  const view = calls().find(([name]) => name === 'surface_view')?.[1];
  const click = calls().find(([name]) => name === 'ui_click')?.[1];
  expect(view).toMatchObject({ touchpoint_id: 'hw_07', offer_variant: 'needs_plus', hook_id: 'happywan_params' });
  expect(click?.entry_id).toBe(view?.entry_id);
  expect(follower).toHaveBeenCalledWith(click?.entry_id);

  account(GUEST);
  await render(<HappyWanParamsOffer key="guest" studioId="cinema" />);
  expect(container.textContent).toContain('View plans');

  account(PLUS_MONTHLY);
  await render(<HappyWanParamsOffer key="plus" studioId="cinema" />);
  expect(container.textContent).not.toContain('Plus and above unlock');
});
