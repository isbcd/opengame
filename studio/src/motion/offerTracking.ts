import { consumePendingAttribution } from './entitlementAttribution';
import { useRef } from 'react';
import { settingsEntryFrom } from './pageTracking';
import { modelFields, newTrackingId, send, slugField, type Fields } from './reporting';
import { useCardImpressions } from './useTemplateImpressions';

export type OfferKind = NonNullable<Fields<'ui_click'>['offer_kind']>;
/** A named touchpoint the card stands for right now (for example hw_03, HappyWan options beyond Lite). */
export type OfferTouchpoint = { touchpoint_id: NonNullable<Fields<'ui_click'>['touchpoint_id']>; offer_variant?: Fields<'ui_click'>['offer_variant'] };
type OfferSource = { studio: string; scene: string } | { settingsSection: 'account' | 'subscription' };

export function createOfferVisit(source: OfferSource) {
  const location = 'settingsSection' in source
    ? { page_name: 'settings', area: 'account', settings_section: source.settingsSection } as const
    : { page_name: 'creative_studio', area: 'asset_create', ...slugField('studio_id', source.studio), ...slugField('scene_id', source.scene) } as const;
  return { fields: { ...location, offer_visit_id: newTrackingId() }, seen: new Set<string>(), entries: new Map<string, string>() };
}
export type OfferVisit = ReturnType<typeof createOfferVisit>;

/** One entry per named touchpoint in a visit, so its exposure, click and checkout return join on `entry_id`. */
function touchpointEntry(visit: OfferVisit, kind: OfferKind, touchpoint: OfferTouchpoint) {
  const key = `${kind}|${touchpoint.touchpoint_id}`;
  let entryId = visit.entries.get(key);
  if (!entryId) { entryId = newTrackingId(); visit.entries.set(key, entryId); }
  return entryId;
}

export function useOfferImpression(visit: OfferVisit | undefined, kind: OfferKind, touchpoint?: OfferTouchpoint) {
  const card = useRef<HTMLElement>(null);
  // A card that turns into a named touchpoint is a new exposure within the same visit, and so is each new activation
  // of it (a click retires its entry), so every click joins an exposure of its own.
  const key = visit && touchpoint ? `${kind}|${touchpoint.touchpoint_id}|${touchpointEntry(visit, kind, touchpoint)}` : kind;
  useCardImpressions(card, key, Boolean(visit && !visit.seen.has(key)), visit?.fields.offer_visit_id ?? '', () => {
    if (visit && !visit.seen.has(key)) {
      visit.seen.add(key);
      send('surface_view', { ...visit.fields, element: 'card', offer_kind: kind,
        ...(touchpoint ? { ...touchpoint, entry_id: touchpointEntry(visit, kind, touchpoint) } : {}) });
    }
    return true;
  }, 'data-generation-offer');
  return card;
}

export function reportOfferClick(
  visit: OfferVisit,
  kind: OfferKind,
  model?: string | null,
  element: 'sign_in' | 'view_plans' | 'manage_subscription' = kind === 'sign_in' ? 'sign_in' : 'view_plans',
  touchpoint?: OfferTouchpoint,
) {
  const settings = visit.fields.page_name === 'settings';
  const signingIn = kind === 'sign_in';
  const attribution = settings
    ? consumePendingAttribution(signingIn ? 'sign_in' : 'subscription', signingIn ? 'settings_signin' : 'settings_subscription')
    : { hookId: signingIn ? 'studio_generate' as const : 'studio_free_gate' as const, entryId: touchpoint ? touchpointEntry(visit, kind, touchpoint) : newTrackingId() };
  // Each activation gets its own entry: the next view of the card starts a new one.
  if (touchpoint && !settings) visit.entries.delete(`${kind}|${touchpoint.touchpoint_id}`);
  const entryFrom = visit.fields.page_name === 'settings' ? settingsEntryFrom() : undefined;
  send('ui_click', { ...visit.fields, element, offer_kind: kind,
    entry_id: attribution.entryId, hook_id: attribution.hookId, ...modelFields(model), ...(entryFrom ? { entry_from: entryFrom } : {}), ...touchpoint });
  return attribution;
}
