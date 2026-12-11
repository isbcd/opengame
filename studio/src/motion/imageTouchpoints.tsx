import { useContext, useState, type MouseEvent, type ReactNode } from 'react';
import { Button } from 'open-design-ui/button';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { useLastAccountSummary } from './AccountSettings';
import { campaignPricingUrl, newCampaignEntryId, pricingLinkTargetProps, useBlackFridayActive, type CampaignEntrySource } from './campaignAttribution';
import { gatewayRequest } from './gatewayClient';
import { routeUpgradeClick, type UpgradeDestination } from './upgradeRouting';
import { notifyProvidersChanged } from './useProviderDirectory';
import type { CreativePage } from './exploreTracking';
import { WorkspaceChromeContext } from './WorkspaceChromeContext';
import { resolveBillingInterval } from './yearEndFlagships';
import type { EntryAttribution } from './entitlementAttribution';
import { YearEndExposure, interactionMethod, reportYearEndClick, reportYearEndView, yearEndExposureKey, yearEndFields, type YearEndFields } from './yearEndTracking';
import { SIGN_UP_CREDIT, hasLiveSignInPerk, signInPerkText } from './signInPerks';
import { useCheckoutReturnRefresh } from './entitlementAttribution';

/**
 * Image page touchpoints (ig_02, ig_03, ig_04, ig_07, ye_08). Same funnel as the Year-End touchpoints (#815):
 *   exposure `surface_view` → click `ui_click` (same `entry_id`) → outcome, which is the sign-in request carrying that
 *   entry (hook `studio_generate` / `header_signin`) for the perks, or the console plans landing for upgrade nudges.
 *
 * Perks only name what `signInPerks` lists as live. Upgrades open the console plans page through `routeUpgradeClick`, like the header,
 * banner and account-menu entries, with public Pricing as the fallback.
 */

/** Appends the sign-up credit to a perk line once `SIGN_UP_CREDIT` is set; unchanged while it is pending. */
export function withSignUpCredit(text: string, t: (key: string, values?: Record<string, string>) => string): string {
  return SIGN_UP_CREDIT ? `${text} · ${t('{credit} sign-up bonus', { credit: SIGN_UP_CREDIT })}` : text;
}

type TouchpointPlace = {
  area: 'asset_create' | 'model_picker' | 'generation_params' | 'header';
  modality?: 'image' | 'video' | 'audio' | 'all';
  studioId?: string;
  page?: CreativePage;
};

/**
 * Starts the OpenDesign browser sign-in with the touchpoint's attribution, as the header's Get started does. Rejects
 * when sign-in could not start, so the caller can open Settings › Account.
 */
export async function startTouchpointSignIn(attribution: EntryAttribution) {
  try {
    const started = await gatewayRequest<{ state?: string; errorCode?: string }>('settings/account/login', 'POST', attribution);
    if (started?.errorCode && started.state !== 'authorizing' && started.state !== 'signed-in') throw new Error(started.errorCode);
  } finally {
    notifyProvidersChanged();
    window.dispatchEvent(new Event('motion:account-changed'));
  }
}

/**
 * Reports a sign-in perk click and starts sign-in under one `entry_id`. `onFailure` runs only when sign-in could not
 * start.
 */
export function signInFromTouchpoint(event: { detail: number }, place: TouchpointPlace, fields: YearEndFields, entryId: string, onFailure?: () => void) {
  const hookId = place.area === 'header' ? 'header_signin' as const : 'studio_generate' as const;
  reportYearEndClick(place.page ?? 'creative_studio', place.area, 'sign_in', {
    ...fields, hook_id: hookId, entry_id: entryId, destination: 'sign_in', interaction_method: interactionMethod(event),
    ...(place.modality ? { modality: place.modality } : {}),
    ...(place.studioId ? { studio_id: place.studioId } : {}),
  });
  const attribution: EntryAttribution = { hookId, entryId,
    ...(place.studioId ? { studioId: place.studioId } : {}),
    ...(place.modality ? { modality: place.modality } : {}) };
  void startTouchpointSignIn(attribution).catch(() => onFailure?.());
  return attribution;
}

/** Opens the console plans page for an upgrade nudge and reports the click with where it landed. */
export function upgradeFromTouchpoint(
  event: MouseEvent<HTMLAnchorElement>, locale: string, source: CampaignEntrySource, entryId: string,
  context: { studioId?: string; modality?: 'image' | 'video' | 'audio' | 'all' }, report: (destination: UpgradeDestination, method: 'keyboard' | 'pointer') => void,
) {
  const method = interactionMethod(event);
  event.currentTarget.href = campaignPricingUrl(locale, source, entryId, context);
  routeUpgradeClick(event, source, entryId, { context, report: destination => report(destination, method) });
}

export function TouchpointExposure({ fields, place, element, hookId, entryId, variant = '' }: {
  fields: YearEndFields; place: TouchpointPlace; element: 'upgrade' | 'tier_badge' | 'sign_in' | 'gate_card';
  hookId: 'studio_generate' | 'header_signin' | 'header_pricing' | 'studio_res_gate' | 'balance_gate_topup'; entryId: string; variant?: string;
}) {
  return <YearEndExposure exposureKey={yearEndExposureKey(fields, `${element}|${variant}|${entryId}`)} report={() =>
    reportYearEndView(place.page ?? 'creative_studio', place.area, element, {
      ...fields, hook_id: hookId, entry_id: entryId,
      ...(place.modality ? { modality: place.modality } : {}),
      ...(place.studioId ? { studio_id: place.studioId } : {}),
    })} />;
}

/**
 * The #815 inline upgrade strip (same look as the resolution hint), for nudges inside the composer and preview. With
 * `href` it is a link to Pricing whose click the caller routes to the console plans page (`upgradeFromTouchpoint`).
 */
export function TouchpointHint({ icon = 'flashlight-fill', text, cta, onClick, href, testId, compact = false, children }: {
  icon?: 'flashlight-fill' | 'lock-line' | 'login-box-line' | 'image-line';
  text: string; cta: string; testId?: string; compact?: boolean; children?: ReactNode;
} & (
  | { href?: undefined; onClick: (event: MouseEvent<HTMLButtonElement>) => void }
  | { href: string; onClick: (event: MouseEvent<HTMLAnchorElement>) => void }
)) {
  const body = <>
    {children}
    <RemixIcon name={icon} size={11} />
    <span className="om-resolution-yearend-hint-text">{text}</span>
    <span className="om-resolution-yearend-hint-cta">{cta}</span>
  </>;
  const className = 'om-resolution-yearend-hint om-image-touchpoint-hint';
  if (href !== undefined) {
    const open = onClick as (event: MouseEvent<HTMLAnchorElement>) => void;
    return <a className={className} href={href} {...pricingLinkTargetProps()} data-compact={compact || undefined} data-testid={testId}
      onClick={open} onAuxClick={event => { if (event.button === 1) open(event); }}>{body}</a>;
  }
  return <Button variant="plain" type="button" className={className} data-compact={compact || undefined} data-testid={testId}
    onClick={onClick as (event: MouseEvent<HTMLButtonElement>) => void}>{body}</Button>;
}

/**
 * The perk strip under the image gallery hero (ig_04), split by sign-in state:
 * - signed out, it states the Nano image sign-in perk and starts sign-in;
 * - signed in without an annual plan, it states the annual discount and opens the console plans page.
 */
export function ImagePerksLine({ studioId }: { studioId?: string }) {
  const { t, locale } = useI18n();
  const chrome = useContext(WorkspaceChromeContext);
  const account = useLastAccountSummary();
  const campaign = useBlackFridayActive();
  const [entryId, setEntryId] = useState(newCampaignEntryId);
  const signedIn = account?.state === 'signed-in';
  const page: CreativePage = 'creative_studio';
  const markCheckoutReturn = useCheckoutReturnRefresh(page, 'header_pricing', { ...(studioId ? { studioId } : {}), modality: 'image' }, { enabled: signedIn });
  const place: TouchpointPlace = { area: 'asset_create', modality: 'image', page, ...(studioId ? { studioId } : {}) };
  const rotate = () => window.setTimeout(() => setEntryId(newCampaignEntryId()), 0);
  if (account?.state === 'signed-out') {
    if (!hasLiveSignInPerk('image')) return null;
    const fields = yearEndFields('ig_04', { account, campaign });
    return <div className="om-image-guest-perks" data-touchpoint="ig_04" data-state="signed-out">
      <TouchpointHint compact icon="login-box-line" testId="image-guest-perks"
        text={withSignUpCredit(signInPerkText('image', t), t)} cta={t('Sign in')}
        onClick={event => {
          signInFromTouchpoint(event, place, fields, entryId, () => chrome?.openAccountSettings?.());
          rotate();
        }}>
        <TouchpointExposure fields={fields} place={place} element="sign_in" hookId="studio_generate" entryId={entryId} />
      </TouchpointHint>
    </div>;
  }
  // Annual subscribers already hold the discount; they get tier upgrades elsewhere (#815).
  if (!signedIn || account.billingUnavailable || resolveBillingInterval(account) === 'year') return null;
  const fields = yearEndFields('ig_04', { account, campaign, targetInterval: 'year' });
  const context = { studioId: studioId ?? 'design', modality: 'image' as const };
  return <div className="om-image-guest-perks" data-touchpoint="ig_04" data-state="signed-in">
    <TouchpointHint compact icon="flashlight-fill" testId="image-annual-offer"
      href={campaignPricingUrl(locale, 'openmotion_header_pricing', entryId, context)}
      text={campaign ? t('Year-End: up to 60% off annual plans') : t('Save more with annual billing')} cta={t('View annual plans')}
      onClick={(event: MouseEvent<HTMLAnchorElement>) => {
        const clickedId = entryId;
        markCheckoutReturn(clickedId);
        upgradeFromTouchpoint(event, locale, 'openmotion_header_pricing', clickedId, context, (destination, method) =>
          reportYearEndClick(page, place.area, 'open_pricing', { ...fields, hook_id: 'header_pricing', entry_id: clickedId,
            destination, interaction_method: method, modality: 'image', ...(studioId ? { studio_id: studioId } : {}) }));
        rotate();
      }}>
      <TouchpointExposure fields={fields} place={place} element="upgrade" hookId="header_pricing" entryId={entryId} />
    </TouchpointHint>
  </div>;
}
