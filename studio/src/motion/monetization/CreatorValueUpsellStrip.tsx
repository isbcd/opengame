import { useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { planMediaEntitlement } from '../../../../shared/account-plan';
import type { AccountSummary } from '../../../../shared/provider-directory';
import { normalizeHookId } from '../../../../tracking/v2/contract';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { mapCreativePageToV2Page } from '../../router/routeRegistry';
import { useV2RouteContext } from '../../router/V2RouteContext';
import { safeLocalStorage } from '../../utils/safeStorage';
import { useAccountSummary } from '../AccountSettings';
import { getPrivateStorageEpoch, isCurrentPrivateStorageEpoch, subscribePrivateStorageInvalidation } from '../swrCache';
import { newCampaignEntryId } from '../campaignAttribution';
import { templateTrackingIds } from '../entitlementAttribution';
import { reportEntitlementGateClick, reportEntitlementGateView } from '../pageTracking';
import { isTrackingV2Protocol, trackV2ElementClicked, trackV2ElementViewedWithEntryId } from '../trackingV2';
import { openPlanGate } from './monetizationGateBus';
import styles from './CreatorValueUpsellStrip.module.css';

export type CreatorValueUpsellVariant =
  | 'work_detail_game'
  | 'template_detail_design'
  | 'my_works_deliverable';

export interface CreatorValueUpsellStripProps {
  variant: CreatorValueUpsellVariant;
  studioId?: 'game' | 'design' | 'motion';
  pageName?: Parameters<typeof reportEntitlementGateView>[0];
  className?: string;
}

const DISMISSED_KEY_PREFIX = 'creator-my-works-upsell-dismissed-v1:';
const DISMISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const dismissedUntilInMemory = new Map<string, number>();
const dismissalListeners = new Set<() => void>();

subscribePrivateStorageInvalidation(() => {
  dismissedUntilInMemory.clear();
  for (const listener of dismissalListeners) listener();
});

function accountKeyFor(account?: AccountSummary | null): string {
  if (!account || account.state !== 'signed-in') return 'anonymous';
  const appUserId = (account as AccountSummary & { appUserId?: string | null }).appUserId?.trim();
  return appUserId || account.user?.email?.trim().toLowerCase() || account.user?.name?.trim().toLowerCase() || 'signed-in';
}

function readMyWorksDismissed(accountKey: string): boolean {
  const now = Date.now();
  const inMemUntil = dismissedUntilInMemory.get(accountKey) ?? 0;
  if (inMemUntil > now) return true;
  try {
    const raw = safeLocalStorage()?.getItem(`${DISMISSED_KEY_PREFIX}${accountKey}`);
    const until = raw ? Number(raw) : 0;
    return Number.isFinite(until) && until > now;
  } catch {
    // fail-open: show creator upsell strip when localStorage is unavailable
    return false;
  }
}

function writeMyWorksDismissed(accountKey: string): void {
  const until = Date.now() + DISMISS_TTL_MS;
  dismissedUntilInMemory.set(accountKey, until);
  try {
    safeLocalStorage()?.setItem(`${DISMISSED_KEY_PREFIX}${accountKey}`, String(until));
  } catch {
    // fail-open: keep in-memory dismissal when localStorage is unavailable
  }
  for (const listener of dismissalListeners) listener();
}

/** Test hook: clear per-account My Works creator upsell dismissal state. */
export function resetCreatorValueUpsellDismissal(): void {
  dismissedUntilInMemory.clear();
  try {
    const storage = safeLocalStorage();
    if (storage) {
      const keysToRemove: string[] = [];
      for (let i = 0; i < storage.length; i += 1) {
        const key = storage.key(i);
        if (key && key.startsWith(DISMISSED_KEY_PREFIX)) keysToRemove.push(key);
      }
      for (const key of keysToRemove) storage.removeItem(key);
    }
  } catch {
    // fail-open: ignore storage cleanup failures in restricted environments
  }
  for (const listener of dismissalListeners) listener();
}

const VARIANT_CONFIG = {
  work_detail_game: {
    hookId: 'work_detail_reskin_upgrade' as const,
    defaultStudio: 'game' as const,
    modality: 'all' as const,
    testId: 'creator-upsell-work-detail-game',
    label: 'Unlock AI game art, SFX & music · Plus',
    dismissible: false,
  },
  template_detail_design: {
    hookId: 'template_detail_media_upgrade' as const,
    defaultStudio: 'design' as const,
    modality: 'image' as const,
    testId: 'creator-upsell-template-detail-design',
    label: 'Unlock hosted AI images & flagship models · Plus',
    dismissible: false,
  },
  my_works_deliverable: {
    hookId: 'my_works_deliverable_upgrade' as const,
    defaultStudio: 'design' as const,
    modality: 'all' as const,
    testId: 'creator-upsell-my-works',
    label: 'Upgrade to Plus for hosted AI art, video & audio (20 concurrent tasks)',
    dismissible: true,
  },
} as const;

/**
 * Reusable non-blocking inline value-add upsell for Free/Go creators across
 * Playable Game Detail, Design Template Detail, and My Works surfaces.
 */
export function CreatorValueUpsellStrip({
  variant,
  studioId,
  pageName = 'creative_studio',
  className,
}: CreatorValueUpsellStripProps) {
  const { t } = useI18n();
  const { account } = useAccountSummary({ eager: false });
  const config = VARIANT_CONFIG[variant];
  const resolvedStudio = studioId ?? config.defaultStudio;
  const accountKey = accountKeyFor(account);
  const storageEpoch = getPrivateStorageEpoch();
  const [dismissed, setDismissed] = useState(() => config.dismissible && readMyWorksDismissed(accountKey));
  const [entryId, setEntryId] = useState<string>(newCampaignEntryId);
  const entryIdRef = useRef(entryId);
  entryIdRef.current = entryId;
  const routeCtx = useV2RouteContext({ page: mapCreativePageToV2Page(pageName) });
  const viewedSigRef = useRef<string | null>(null);

  useEffect(() => {
    if (!config.dismissible) return;
    const sync = () => setDismissed(readMyWorksDismissed(accountKey));
    sync();
    dismissalListeners.add(sync);
    return () => {
      dismissalListeners.delete(sync);
    };
  }, [accountKey, config.dismissible]);

  const eligible = Boolean(
    (!config.dismissible || !dismissed)
      && account?.state === 'signed-in'
      && !account.billingUnavailable
      && planMediaEntitlement(account.plan) === 'not-included',
  );

  const v2HookId = normalizeHookId(config.hookId) ?? 'free_limit_gate';

  useEffect(() => {
    if (!eligible || routeCtx.suppressed) return;
    const sig = `${variant}:${resolvedStudio}:${accountKey}`;
    if (viewedSigRef.current === sig) return;
    viewedSigRef.current = sig;
    const v2Result = trackV2ElementViewedWithEntryId(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'gate',
        hook_id: v2HookId,
        entry_id: entryIdRef.current,
        ...templateTrackingIds(),
      },
      { studio: resolvedStudio, viewKey: `${config.hookId}:${resolvedStudio}` },
    );
    const effectiveEntryId =
      v2Result?.status === 'duplicate' && v2Result.entryId ? v2Result.entryId : entryIdRef.current;
    if (effectiveEntryId !== entryIdRef.current) {
      entryIdRef.current = effectiveEntryId;
      setEntryId(effectiveEntryId);
    }
    reportEntitlementGateView(pageName, config.hookId, {
      studio_id: resolvedStudio,
      modality: config.modality,
      entry_id: effectiveEntryId,
    });
  }, [
    eligible,
    routeCtx.suppressed,
    routeCtx.page,
    routeCtx.scene,
    variant,
    resolvedStudio,
    accountKey,
    pageName,
    config.hookId,
    config.modality,
    v2HookId,
  ]);

  if (!eligible) return null;

  function handleUpgrade() {
    const clickedId = entryIdRef.current;
    reportEntitlementGateClick(pageName, 'open_pricing', config.hookId, {
      studio_id: resolvedStudio,
      modality: config.modality,
      entry_id: clickedId,
    });
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'upgrade',
        option_value: config.hookId,
        hook_id: v2HookId,
        entry_id: clickedId,
        ...templateTrackingIds(),
      },
      { studio: resolvedStudio },
    );
    openPlanGate({
      pageName,
      studioId: resolvedStudio,
      modality: config.modality,
      entryId: clickedId,
      hookId: config.hookId,
      requiredPlan: 'plus',
    });
    if (typeof isTrackingV2Protocol !== 'function' || !isTrackingV2Protocol()) {
      setEntryId(newCampaignEntryId());
    }
  }

  function handleDismiss() {
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'dismiss',
        option_value: config.hookId,
        hook_id: v2HookId,
        entry_id: entryIdRef.current,
        ...templateTrackingIds(),
      },
      { studio: resolvedStudio },
    );
    if (isCurrentPrivateStorageEpoch(storageEpoch)) writeMyWorksDismissed(accountKey);
  }

  if (variant === 'my_works_deliverable') {
    return (
      <div
        className={className ? `${styles.creatorBar} ${className}` : styles.creatorBar}
        role="status"
        data-testid={config.testId}
      >
        <div className={styles.creatorCopy}>
          <RemixIcon name="sparkling-line" size={15} className={styles.compactIcon} />
          <span>{t(config.label)}</span>
        </div>
        <div className={styles.creatorActions}>
          <Button size="sm" variant="primary" type="button" onClick={handleUpgrade}>
            {t('Upgrade to Plus')}
          </Button>
          <IconButton
            size="sm"
            variant="plain"
            type="button"
            aria-label={t('Dismiss')}
            onClick={handleDismiss}
            icon={<RemixIcon name="close-line" size={14} />}
          />
        </div>
      </div>
    );
  }

  return (
    <Button
      variant="plain"
      type="button"
      className={className ? `${styles.compactRow} ${className}` : styles.compactRow}
      data-testid={config.testId}
      onClick={handleUpgrade}
    >
      <span className={styles.compactLead}>
        <RemixIcon name="sparkling-line" size={14} className={styles.compactIcon} />
        <span>{t(config.label)}</span>
      </span>
      <RemixIcon name="arrow-right-s-line" size={15} className={styles.compactArrow} />
    </Button>
  );
}
