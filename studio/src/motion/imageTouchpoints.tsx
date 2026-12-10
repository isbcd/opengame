import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Button } from 'open-design-ui/button';
import type { Model } from '../../../shared/gateway';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { useLastAccountSummary } from './AccountSettings';
import { newCampaignEntryId, useBlackFridayActive } from './campaignAttribution';
import { openResolutionGate } from './monetization/monetizationGateBus';
import { normalizePlanTier } from './yearEndFlagships';
import type { EntryAttribution } from './entitlementAttribution';
import { isFreeAfterSignInImageModel, modelFamilyLabel } from './imageMenuModels';
import { YearEndExposure, interactionMethod, reportYearEndClick, reportYearEndView, yearEndExposureKey, yearEndFields, type YearEndFields } from './yearEndTracking';

/**
 * Image generation page touchpoints (ig_01–ig_06). Same funnel as the Year-End touchpoints (#815):
 *   exposure `surface_view` → click `ui_click` (same `entry_id`) → outcome, which is the existing sign-in result for the
 *   sign-in perks (hook `studio_generate`) or the unified upgrade modal (touchpoint 11) for upgrade nudges.
 *
 * Sign-in perks only name what the client knows for sure: the OpenDesign image models a signed-in Free account can use
 * (`isFreeAfterSignInImageModel`). Sign-up credit amounts come from the account service and are not shown.
 */

/** Labels of the free-after-sign-in image models present in this catalog, in catalog order. */
export function freeAfterSignInModelNames(models: ReadonlyArray<Model>): string[] {
  const names: string[] = [];
  for (const model of models) {
    if (!isFreeAfterSignInImageModel(model)) continue;
    const name = modelFamilyLabel(model);
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

type SignInHandler = (attribution: EntryAttribution) => void;
let signInHandler: SignInHandler | null = null;

/**
 * The composer's sign-in card owns the account sign-in flow (it shows the authorization status). Other image touchpoints
 * hand their sign-in to it so the visitor sees one authorization state and the outcome keeps the touchpoint's entry.
 */
export function useGuestSignInHandler(handler: SignInHandler | null) {
  const latest = useRef(handler);
  latest.current = handler;
  useEffect(() => {
    if (!handler) return;
    const registered: SignInHandler = attribution => latest.current?.(attribution);
    signInHandler = registered;
    return () => { if (signInHandler === registered) signInHandler = null; };
  }, [Boolean(handler)]);
}

/** Starts sign-in through the composer card. Returns false when no card is mounted (the caller falls back). */
export function requestGuestSignIn(attribution: EntryAttribution): boolean {
  if (!signInHandler) return false;
  signInHandler(attribution);
  return true;
}

type TouchpointPlace = {
  area: 'asset_create' | 'model_picker' | 'generation_params' | 'asset_detail';
  modality?: 'image' | 'video' | 'audio' | 'all';
  studioId?: string;
};

/** Reports a sign-in perk click and starts sign-in under one `entry_id`; returns the attribution used. */
export function signInFromTouchpoint(event: { detail: number }, place: TouchpointPlace, fields: YearEndFields, entryId: string, fallback?: () => void) {
  reportYearEndClick('creative_studio', place.area, 'sign_in', {
    ...fields, hook_id: 'studio_generate', entry_id: entryId, destination: 'sign_in', interaction_method: interactionMethod(event),
    ...(place.modality ? { modality: place.modality } : {}),
    ...(place.studioId ? { studio_id: place.studioId } : {}),
  });
  const attribution: EntryAttribution = { hookId: 'studio_generate', entryId,
    ...(place.studioId ? { studioId: place.studioId } : {}),
    ...(place.modality ? { modality: place.modality } : {}) };
  if (!requestGuestSignIn(attribution)) fallback?.();
  return attribution;
}

export function TouchpointExposure({ fields, place, element, hookId, entryId, variant = '' }: {
  fields: YearEndFields; place: TouchpointPlace; element: 'upgrade' | 'tier_badge' | 'sign_in' | 'gate_card';
  hookId: 'studio_generate' | 'studio_res_gate' | 'balance_gate_topup'; entryId: string; variant?: string;
}) {
  return <YearEndExposure exposureKey={yearEndExposureKey(fields, `${element}|${variant}|${entryId}`)} report={() =>
    reportYearEndView('creative_studio', place.area, element, {
      ...fields, hook_id: hookId, entry_id: entryId,
      ...(place.modality ? { modality: place.modality } : {}),
      ...(place.studioId ? { studio_id: place.studioId } : {}),
    })} />;
}

/** The #815 inline upgrade strip (same look as the resolution hint), for nudges inside the composer and preview. */
export function TouchpointHint({ icon = 'flashlight-fill', text, cta, onClick, testId, compact = false, children }: {
  icon?: 'flashlight-fill' | 'lock-line' | 'login-box-line' | 'image-line';
  text: string; cta: string; onClick: (event: MouseEvent<HTMLButtonElement>) => void; testId?: string; compact?: boolean; children?: ReactNode;
}) {
  return <Button variant="plain" type="button" className="om-resolution-yearend-hint om-image-touchpoint-hint" data-compact={compact || undefined} data-testid={testId} onClick={onClick}>
    {children}
    <RemixIcon name={icon} size={11} />
    <span className="om-resolution-yearend-hint-text">{text}</span>
    <span className="om-resolution-yearend-hint-cta">{cta}</span>
  </Button>;
}


/** Touchpoint ig_04: the sign-in perk under the image gallery hero, shown to signed-out visitors only. */
export function GuestPerksLine({ models, studioId }: { models: ReadonlyArray<Model>; studioId?: string }) {
  const { t } = useI18n();
  const account = useLastAccountSummary();
  const campaign = useBlackFridayActive();
  const names = freeAfterSignInModelNames(models);
  const [entryId, setEntryId] = useState(newCampaignEntryId);
  if (account?.state !== 'signed-out' || names.length === 0) return null;
  const fields = yearEndFields('ig_04', { account, campaign });
  const place = { area: 'asset_create' as const, modality: 'image' as const, ...(studioId ? { studioId } : {}) };
  return <div className="om-image-guest-perks">
    <TouchpointHint compact icon="login-box-line" testId="image-guest-perks"
      text={t('Sign in to create for free · {models}', { models: names.join(' · ') })} cta={t('Sign in')}
      onClick={event => {
        signInFromTouchpoint(event, place, fields, entryId, () => {
          document.querySelector<HTMLTextAreaElement>('.om-dock-prompt-input, .om-media-prompt')?.focus();
        });
        window.setTimeout(() => setEntryId(newCampaignEntryId()), 0);
      }}>
      <TouchpointExposure fields={fields} place={place} element="sign_in" hookId="studio_generate" entryId={entryId} />
    </TouchpointHint>
  </div>;
}

/**
 * Touchpoint ig_06: next to Download in the large preview, a light nudge to the 2K / 4K output Pro unlocks. Shown to
 * signed-in Free, Go and Plus accounts; it opens the unified upgrade modal (touchpoint 11) under the same entry.
 */
export function HighResUpgradeHint({ studioId }: { studioId?: string }) {
  const { t } = useI18n();
  const account = useLastAccountSummary();
  const campaign = useBlackFridayActive();
  const [entryId, setEntryId] = useState(newCampaignEntryId);
  const tier = account?.state === 'signed-in' ? normalizePlanTier(account.plan) : undefined;
  if (tier !== 'free' && tier !== 'go' && tier !== 'plus') return null;
  const fields = yearEndFields('ig_06', { account, campaign, targetTier: 'pro' });
  const place = { area: 'asset_detail' as const, modality: 'image' as const, ...(studioId ? { studioId } : {}) };
  const resolutions = '2K / 4K';
  return <TouchpointHint compact icon="image-line" testId="image-high-res-hint"
    text={campaign ? t('Year-End 60% off · Unlock {resolutions}', { resolutions }) : t('Upgrade to Pro for {resolutions} output', { resolutions })}
    cta={t('Upgrade')}
    onClick={event => {
      reportYearEndClick('creative_studio', 'asset_detail', 'open_upgrade', { ...fields, hook_id: 'studio_res_gate', entry_id: entryId,
        interaction_method: interactionMethod(event), modality: 'image', ...(studioId ? { studio_id: studioId } : {}) });
      openResolutionGate({ resolutionLabel: resolutions, pageName: 'creative_studio', modality: 'image', entryId, ...(studioId ? { studioId } : {}) });
      window.setTimeout(() => setEntryId(newCampaignEntryId()), 0);
    }}>
    <TouchpointExposure fields={fields} place={place} element="upgrade" hookId="studio_res_gate" entryId={entryId} />
  </TouchpointHint>;
}
