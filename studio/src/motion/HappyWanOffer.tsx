import { useState, type MouseEvent, type ReactNode } from 'react';
import type { AccountSummary } from '../../../shared/provider-directory';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { useAccountSummary } from './AccountSettings';
import { campaignPlansAttribution, campaignPricingUrl, newCampaignEntryId, pricingLinkTargetProps, useBlackFridayActive, type CampaignEntrySource } from './campaignAttribution';
import { useCheckoutReturnRefresh } from './entitlementAttribution';
import { gatewayRequest } from './gatewayClient';
import { send } from './reporting';
import { signInFreeQuotaParams } from './signInFreeQuota';
import { routeUpgradeClick } from './upgradeRouting';
import { notifyProvidersChanged } from './useProviderDirectory';
import { openExternalUrl } from '../utils/platformHost';
import { normalizePlanTier, resolveBillingInterval } from './yearEndFlagships';
import { interactionMethod, useYearEndExposure, yearEndExposureKey, yearEndFields, type YearEndFields, type YearEndTargetTier } from './yearEndTracking';
import styles from './HappyWanOffer.module.css';

/**
 * HappyWan video touchpoints (hw_02, hw_04, hw_05, hw_06, hw_07; hw_03 lives in the composer's sign-in and plan cards,
 * ProviderSetupNotice). Each one tells the viewer what HappyWan can do on a paid plan and, where the
 * viewer can act on it, opens the console plans dialog the same way the Year-End touchpoints do (`routeUpgradeClick`:
 * a guest signs in first; public Pricing is the fallback). Tracking follows the Year-End three steps: `surface_view`
 * (exposure), `ui_click` (click with its landing) and the checkout return (`entitlement_refresh_result`), joined by
 * `entry_id`.
 *
 * Every number shown comes from the live catalogue (`account:happywan`: 480p–1080p, 2–30 s or automatic, seven aspect
 * ratios, up to five reference images) or from copy the Year-End touchpoints already show. Free and Go do not include
 * media generation (`planMediaEntitlement`), so the plan named is always "Plus and above".
 */

export { isHappyWanModel } from './happyWanModel';

/** HappyWan Lite's whole range (catalogue `account:happywan-lite`): anything beyond it is a full-HappyWan option. */
const LITE = { resolutions: ['480p'], durations: [5], ratios: ['16:9', '9:16', '1:1'], references: 1 } as const;

/** Whether one parameter value is beyond what HappyWan Lite makes (hw_07 marks such options in the parameter popovers). */
export function happyWanBeyondLite(key: string, value: unknown): boolean {
  if (key === 'resolution') return typeof value === 'string' && !(LITE.resolutions as readonly string[]).includes(value.trim().toLowerCase());
  if (key === 'aspect_ratio' || key === 'ratio') return typeof value === 'string' && value !== 'adaptive' && !(LITE.ratios as readonly string[]).includes(value.trim());
  if (key === 'duration') {
    const seconds = Number(value);
    return value !== undefined && value !== null && value !== '' && (!Number.isFinite(seconds) || seconds <= 0 || !(LITE.durations as readonly number[]).includes(Math.round(seconds)));
  }
  return false;
}

/** The parameter popovers hw_07 speaks in. */
export const HAPPYWAN_PARAMETER_KEYS: readonly string[] = ['resolution', 'duration', 'aspect_ratio', 'ratio'];

export type HappyWanSelection = { resolution?: unknown; duration?: unknown; ratio?: unknown; references?: number };

/** The chosen options that HappyWan Lite cannot make, as short labels in the order the composer shows them. */
export function happyWanUpgradeOptions(selection: HappyWanSelection, t: (key: string, values?: Record<string, string | number>) => string): string[] {
  const options: string[] = [];
  const ratio = typeof selection.ratio === 'string' ? selection.ratio.trim() : undefined;
  if (ratio && ratio !== 'adaptive' && !(LITE.ratios as readonly string[]).includes(ratio)) options.push(ratio);
  const resolution = typeof selection.resolution === 'string' ? selection.resolution.trim().toLowerCase() : undefined;
  if (resolution && !(LITE.resolutions as readonly string[]).includes(resolution)) options.push(resolution);
  const duration = Number(selection.duration);
  if (selection.duration !== undefined && selection.duration !== null && selection.duration !== '') {
    if (!Number.isFinite(duration) || duration <= 0) options.push(t('Auto length'));
    else if (!(LITE.durations as readonly number[]).includes(Math.round(duration))) options.push(t('{count}s', { count: Math.round(duration) }));
  }
  if ((selection.references ?? 0) > LITE.references) options.push(t('{count} references', { count: selection.references ?? 0 }));
  return options;
}

export type HappyWanAudience = 'unknown' | 'guest' | 'needs_plus' | 'plus' | 'paid' | 'ultra';

/** Who is looking: guest, an account whose plan has no video (Free / Go), Plus, Pro / Max, or Ultra; and whether it is annual. */
export function happyWanAudience(account: Pick<AccountSummary, 'state' | 'plan' | 'billingInterval' | 'billingUnavailable'> | null | undefined, fallbackPlan?: string) {
  if (!account) {
    const tier = normalizePlanTier(fallbackPlan);
    if (!tier) return { audience: 'unknown' as HappyWanAudience, annual: false, interval: undefined };
    return { audience: audienceForTier(tier), annual: false, interval: undefined };
  }
  if (account.state !== 'signed-in') return { audience: 'guest' as HappyWanAudience, annual: false, interval: undefined };
  if (account.billingUnavailable) return { audience: 'unknown' as HappyWanAudience, annual: false, interval: undefined };
  const tier = normalizePlanTier(account.plan);
  return { audience: tier ? audienceForTier(tier) : 'unknown' as HappyWanAudience, annual: resolveBillingInterval(account) === 'year', interval: resolveBillingInterval(account) };
}

/**
 * Whether "switch to annual" applies: a paid plan not billed yearly. Ultra needs a known monthly interval, matching
 * the sidebar card (ye_04), which hides Ultra when the interval is unknown.
 */
export function canSwitchToAnnual({ audience, annual, interval }: ReturnType<typeof happyWanAudience>) {
  if (annual) return false;
  if (audience === 'ultra') return interval === 'month';
  return audience === 'plus' || audience === 'paid';
}

function audienceForTier(tier: NonNullable<ReturnType<typeof normalizePlanTier>>): HappyWanAudience {
  if (tier === 'free' || tier === 'go') return 'needs_plus';
  if (tier === 'plus') return 'plus';
  if (tier === 'ultra') return 'ultra';
  if (tier === 'pro' || tier === 'max') return 'paid';
  return 'unknown';
}

export type HappyWanTouchpoint = 'hw_02' | 'hw_04' | 'hw_05' | 'hw_07' | 'hw_08';
export type HappyWanVariant = 'sign_in_first' | 'needs_plus' | 'go_annual' | 'high_speed_queue';

const SOURCE: Record<HappyWanTouchpoint, CampaignEntrySource> = {
  hw_02: 'opengame_happywan_hub',
  hw_04: 'opengame_happywan_generating',
  hw_05: 'opengame_happywan_result',
  hw_07: 'opengame_happywan_params',
  hw_08: 'opengame_happywan_signin',
};
const HOOK = { hw_02: 'happywan_hub', hw_04: 'happywan_generating', hw_05: 'happywan_result', hw_07: 'happywan_params', hw_08: 'happywan_signin' } as const;
const TARGET: Record<HappyWanVariant, { tier?: YearEndTargetTier; interval?: 'month' | 'year' }> = {
  sign_in_first: {},
  needs_plus: { tier: 'plus' },
  go_annual: { interval: 'year' },
  high_speed_queue: { tier: 'pro' },
};

type OfferPage = 'explore' | 'model_hub' | 'creative_studio';

export function happyWanOfferFields(touchpoint: 'hw_06' | HappyWanTouchpoint, variant: HappyWanVariant, account: AccountSummary | null | undefined, campaign: boolean): YearEndFields {
  const target = TARGET[variant];
  return {
    ...yearEndFields(touchpoint, { account, campaign, ...(target.tier ? { targetTier: target.tier } : {}), ...(target.interval ? { targetInterval: target.interval } : {}) }),
    offer_variant: variant,
  };
}

/**
 * A guest's click on a HappyWan touchpoint: start the OpenDesign sign-in (the browser sign-in the header uses) with the
 * touchpoint's attribution. Guests are offered the sign-in perk only, so nothing opens after the sign-in.
 */
export async function startHappyWanSignIn(attribution: { hookId: string; entryId: string; studioId?: string; modality?: string }) {
  const started = await gatewayRequest<AccountSummary>('settings/account/login', 'POST', attribution);
  notifyProvidersChanged();
  window.dispatchEvent(new Event('motion:account-changed'));
  const activationUrl = typeof started?.authorizationUrl === 'string' ? started.authorizationUrl.trim() : '';
  if (started?.state === 'authorizing' && started.browserOpened === false && activationUrl) {
    window.open(activationUrl, '_blank', 'noopener,noreferrer');
    return;
  }
  // A sign-in the service refused (a backoff after a failed attempt, say) answers 200 without starting: let the caller
  // fall back.
  if (started?.state !== 'authorizing' && started?.state !== 'signed-in') throw new Error('OpenDesign sign-in did not start');
}

/** Pricing fallback after an async failure: a new window may be blocked by then, so a top-level browser navigates. */
export function openHappyWanFallback(url: string) {
  if (pricingLinkTargetProps().target) void openExternalUrl(url).catch(() => {});
  else window.location.assign(url);
}

/** The guest sign-in perk on a HappyWan touchpoint, from `signInFreeQuota.ts`. */
export function useHappyWanSignInPerk() {
  const { t } = useI18n();
  return {
    videos: t('Sign in to generate {videos} HappyWan videos free', signInFreeQuotaParams()),
    either: t('Sign in to generate {videos} HappyWan videos or {images} Nano images free', signInFreeQuotaParams()),
  };
}

/**
 * One HappyWan offer line: an icon, the copy and an upgrade link. Mount it only when it should show; it reports one
 * exposure per mount (or per changed offer) and rotates its `entry_id` after each click.
 */
/**
 * The checkout-return follower for a touchpoint whose line can disappear while checkout is open (a job finishes, the
 * lightbox closes). Call it in a component that stays mounted and pass the result as `checkoutReturn`.
 */
export function useHappyWanCheckoutReturn(touchpoint: 'hw_04' | 'hw_05' | 'hw_07', studioId: string) {
  return useCheckoutReturnRefresh('creative_studio', HOOK[touchpoint], { studioId, modality: 'video' });
}

export function HappyWanOffer({ touchpoint, variant, page, account, campaign, studioId, copy, cta, layout = 'line', testId, onUpgrade, checkoutReturn }: {
  touchpoint: HappyWanTouchpoint;
  variant: HappyWanVariant;
  page: OfferPage;
  account: AccountSummary | null | undefined;
  campaign: boolean;
  studioId: string;
  copy: ReactNode;
  cta: string;
  /** `line`: inline beside other controls; `bar`: a full-width strip; `footer`: inside a dialog footer. */
  layout?: 'line' | 'bar' | 'footer';
  testId?: string;
  onUpgrade?: () => void;
  /** A follower from `useHappyWanCheckoutReturn` that outlives this line; without it the line follows its own checkout. */
  checkoutReturn?: (entryId: string) => void;
}) {
  const { locale } = useI18n();
  const [entryId, setEntryId] = useState(newCampaignEntryId);
  const hookId = HOOK[touchpoint];
  const source = SOURCE[touchpoint];
  const context = { studioId, modality: 'video' as const };
  const ownCheckoutReturn = useCheckoutReturnRefresh(page, hookId, context, { enabled: !checkoutReturn });
  const markCheckoutReturn = checkoutReturn ?? ownCheckoutReturn;
  const fields = happyWanOfferFields(touchpoint, variant, account, campaign);
  const common = { hook_id: hookId, studio_id: studioId, modality: 'video' as const, hub_id: 'happywan' };
  useYearEndExposure(true, yearEndExposureKey(fields, `${variant}|${entryId}`), () =>
    send('surface_view', { page_name: page, area: 'model_offer', element: 'upgrade', ...fields, ...common, entry_id: entryId }));
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    const clickedId = entryId;
    const method = interactionMethod(event);
    event.currentTarget.href = campaignPricingUrl(locale, source, clickedId, context);
    const report = (element: 'open_upgrade' | 'sign_in', destination: 'amr_plans' | 'landing_pricing' | 'sign_in') => send('ui_click', {
      page_name: page, area: 'model_offer', element, ...fields, ...common, entry_id: clickedId, destination, interaction_method: method,
    });
    if (variant === 'sign_in_first') {
      // Guests are offered the sign-in perk: the click signs in, and Pricing stays the fallback when that cannot start.
      // Read the fallback now: React clears `currentTarget` once this handler returns.
      const fallback = event.currentTarget.href;
      event.preventDefault();
      // Report where the click landed once the sign-in settles: the sign-in, or Pricing when it could not start.
      void startHappyWanSignIn(campaignPlansAttribution(source, clickedId, context)).then(
        () => report('sign_in', 'sign_in'),
        () => { report('sign_in', 'landing_pricing'); openHappyWanFallback(fallback); },
      );
      onUpgrade?.();
      window.setTimeout(() => setEntryId(newCampaignEntryId()), 0);
      return;
    }
    markCheckoutReturn(clickedId);
    routeUpgradeClick(event, source, clickedId, {
      context,
      report: destination => report('open_upgrade', destination),
    });
    onUpgrade?.();
    window.setTimeout(() => setEntryId(newCampaignEntryId()), 0);
  };
  return <div className={styles.offer} data-layout={layout} data-variant={variant} data-campaign={campaign ? 'year-end' : undefined} role="note" data-testid={testId}>
    <span className={styles.icon} aria-hidden="true">
      <RemixIcon name={variant === 'sign_in_first' ? 'login-box-line' : variant === 'needs_plus' ? 'lock-line' : variant === 'high_speed_queue' ? 'flashlight-fill' : 'sparkling-line'} size={13} />
    </span>
    <span className={styles.copy}>{copy}</span>
    <a className={styles.cta} href={campaignPricingUrl(locale, source, entryId, context)} {...pricingLinkTargetProps()}
      onClick={open} onAuxClick={event => { if (event.button === 1) open(event); }}>
      {cta}<RemixIcon name="arrow-right-up-line" size={12} />
    </a>
  </div>;
}

/** hw_02 · Model Hub: HappyWan's capabilities, then what this viewer's plan needs to use them. */
/**
 * hw_07: under a HappyWan parameter popover, for guests and plans without video, what Plus unlocks. Options beyond Lite
 * carry a Plus mark beside it; nothing is blocked here (the composer's own card still gates generation).
 */
export function HappyWanParamsOffer({ studioId, checkoutReturn }: { studioId: string; checkoutReturn?: (entryId: string) => void }) {
  const { t } = useI18n();
  const perk = useHappyWanSignInPerk();
  const { account } = useAccountSummary();
  const campaign = useBlackFridayActive();
  const { audience } = happyWanAudience(account);
  if (audience !== 'guest' && audience !== 'needs_plus') return null;
  const variant = audience === 'guest' ? 'sign_in_first' as const : 'needs_plus' as const;
  return <HappyWanOffer touchpoint="hw_07" variant={variant} page="creative_studio" studioId={studioId} account={account} campaign={campaign}
    testId="happywan-params-offer" checkoutReturn={checkoutReturn}
    copy={audience === 'guest' ? perk.videos : t('Plus and above unlock HappyWan 1080p, 30s and 7 aspect ratios')}
    cta={audience === 'guest' ? t('Sign in now') : t('Upgrade')} />;
}

export function HappyWanHubOffer() {
  const { t } = useI18n();
  const perk = useHappyWanSignInPerk();
  const { account } = useAccountSummary();
  const campaign = useBlackFridayActive();
  const viewer = happyWanAudience(account);
  const { audience } = viewer;
  const offer = audience === 'guest'
    ? { variant: 'sign_in_first' as const, copy: perk.videos, cta: t('Sign in now') }
    : audience === 'needs_plus'
      ? { variant: 'needs_plus' as const, copy: campaign ? t('HappyWan needs Plus or above · Year-End annual up to 60% off') : t('HappyWan needs Plus or above'), cta: t('Upgrade') }
      : campaign && canSwitchToAnnual(viewer)
        ? { variant: 'go_annual' as const, copy: t('Switch to annual: HappyWan up to 365 days unlimited'), cta: t('Switch to annual') }
        : null;
  return <div className={styles.hub} data-testid="happywan-hub-offer">
    <ul className={styles.caps} aria-label={t('HappyWan capabilities')}>
      {[t('Up to 1080p'), t('Up to 30s per clip'), t('7 aspect ratios'), t('Up to 5 reference images')].map(label => <li key={label} className={styles.cap}>{label}</li>)}
    </ul>
    {offer && <HappyWanOffer touchpoint="hw_02" page="model_hub" studioId="model-hub" layout="bar" account={account} campaign={campaign} {...offer} />}
  </div>;
}

/** hw_04 · A HappyWan job is queued or generating on Plus: Pro and above use the high-speed queue. */
export function HappyWanGeneratingOffer({ studioId, checkoutReturn }: { studioId: string; checkoutReturn?: (entryId: string) => void }) {
  const { t } = useI18n();
  const { account } = useAccountSummary();
  const campaign = useBlackFridayActive();
  if (happyWanAudience(account).audience !== 'plus') return null;
  return <HappyWanOffer touchpoint="hw_04" variant="high_speed_queue" page="creative_studio" studioId={studioId} account={account} campaign={campaign}
    testId="happywan-generating-offer" copy={t('Pro and above use the high-speed queue')} cta={t('Upgrade')} checkoutReturn={checkoutReturn} />;
}

/** hw_05 · A finished HappyWan video during Year-End, for a paid plan not yet annual: annual makes HappyWan unlimited. */
export function HappyWanResultOffer({ studioId, checkoutReturn }: { studioId: string; checkoutReturn?: (entryId: string) => void }) {
  const { t } = useI18n();
  const { account } = useAccountSummary();
  const campaign = useBlackFridayActive();
  if (!campaign || !canSwitchToAnnual(happyWanAudience(account))) return null;
  return <HappyWanOffer touchpoint="hw_05" variant="go_annual" page="creative_studio" studioId={studioId} account={account} campaign={campaign}
    layout="footer" testId="happywan-result-offer" checkoutReturn={checkoutReturn}
    copy={t('Year-End annual: HappyWan up to 365 days unlimited · up to 60% off')} cta={t('Switch to annual')} />;
}

/**
 * hw_08 · the video page's own sign-in entry, under the guide's try-preset bar (happywan4.live puts "Sign in with
 * OpenDesign" in the empty preview). Guests only; it names both sign-in perks, of which a new account gets one.
 */
export function HappyWanGuestSignIn({ studioId }: { studioId: string }) {
  const { t } = useI18n();
  const { account } = useAccountSummary();
  const campaign = useBlackFridayActive();
  const perk = useHappyWanSignInPerk();
  if (happyWanAudience(account).audience !== 'guest') return null;
  return <HappyWanOffer touchpoint="hw_08" variant="sign_in_first" page="creative_studio" studioId={studioId} account={account} campaign={campaign}
    layout="bar" testId="happywan-guest-sign-in" copy={perk.either} cta={t('Sign in with OpenDesign')} />;
}
