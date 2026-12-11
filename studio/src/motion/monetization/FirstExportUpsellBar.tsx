import { useEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { planMediaEntitlement } from '../../../../shared/account-plan';
import type { AccountSummary } from '../../../../shared/provider-directory';
import type { CreativePage } from '../exploreTracking';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { useAccountSummary } from '../AccountSettings';
import { newCampaignEntryId } from '../campaignAttribution';
import { reportEntitlementGateClick, reportEntitlementGateView } from '../pageTracking';
import { routeGateUpgradeClick } from '../upgradeRouting';
import { useCheckoutReturnRefresh } from '../entitlementAttribution';

const DISMISSED_KEY_PREFIX = 'opengame.first-export-upsell.dismissed.v1:';
const dismissedAccountsInMemory = new Set<string>();
const dismissalListeners = new Set<() => void>();

// Only the account's own email or name identifies it: the local account summary carries no account id.
const UNIDENTIFIED_KEYS = new Set(['anonymous', 'signed-in']);

function accountDismissalKey(account?: AccountSummary | null): string {
  if (!account || account.state !== 'signed-in') return 'anonymous';
  const raw = account.user?.email?.trim().toLowerCase() || account.user?.name?.trim().toLowerCase();
  return raw || 'signed-in';
}

function readDismissed(accountKey: string): boolean {
  if (dismissedAccountsInMemory.has(accountKey)) return true;
  if (UNIDENTIFIED_KEYS.has(accountKey)) return false;
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(`${DISMISSED_KEY_PREFIX}${accountKey}`) === '1';
  } catch {
    return false;
  }
}

function writeDismissed(accountKey: string): void {
  dismissedAccountsInMemory.add(accountKey);
  try {
    // An account without an email or name keeps the dismissal for this session only, so it never hides the bar
    // from another unidentified profile on the same device.
    if (typeof window !== 'undefined' && !UNIDENTIFIED_KEYS.has(accountKey)) window.localStorage.setItem(`${DISMISSED_KEY_PREFIX}${accountKey}`, '1');
  } catch {
    // Keep in-memory dismissal when storage is unavailable.
  }
  for (const listener of dismissalListeners) listener();
}

/** Test hook: reset all per-account dismissal state. */
export function resetFirstExportUpsellDismissal(): void {
  dismissedAccountsInMemory.clear();
  try {
    if (typeof window !== 'undefined') {
      const keysToRemove: string[] = [];
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const key = window.localStorage.key(i);
        if (key && key.startsWith(DISMISSED_KEY_PREFIX)) keysToRemove.push(key);
      }
      for (const key of keysToRemove) window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage failures in restricted environments.
  }
  for (const listener of dismissalListeners) listener();
}

const STUDIO_COPY: Record<'motion' | 'game' | 'design', { title: string; subtitle: string }> = {
  motion: {
    title: 'Upgrade to Plus to unlock hosted image, video & audio generation',
    subtitle: 'Includes 20 concurrent tasks and 30+ flagship models.',
  },
  game: {
    title: 'Upgrade to Plus to unlock AI game art, SFX & music',
    subtitle: 'Includes 20 concurrent tasks and hosted multimodal models.',
  },
  design: {
    title: 'Upgrade to Plus to unlock flagship models & cloud deploys',
    subtitle: 'Includes hosted image generation and 3 cloud deploys/mo.',
  },
};

export interface FirstExportUpsellBarProps {
  studioId: 'motion' | 'game' | 'design';
  pageName?: CreativePage;
  className?: string;
}

/**
 * Lightweight inline bar shown once per account after a Free/Go user's first export or deliverable.
 * Never blocks download/play actions, stays silent for Plus+ accounts, and syncs dismissal across mounted bars.
 */
export function FirstExportUpsellBar({
  studioId,
  pageName = 'creative_studio',
  className,
}: FirstExportUpsellBarProps) {
  const { t, locale } = useI18n();
  const { account } = useAccountSummary();
  // Back from the plans page, refresh the account: an upgraded account no longer sees the bar.
  const markCheckoutReturn = useCheckoutReturnRefresh(pageName, 'export_done_upsell', { studioId });
  const accountKey = accountDismissalKey(account);
  const [dismissed, setDismissed] = useState(() => readDismissed(accountKey));
  const [entryId, setEntryId] = useState(newCampaignEntryId);
  const viewedAccountRef = useRef<string | null>(null);

  useEffect(() => {
    const sync = () => setDismissed(readDismissed(accountKey));
    sync();
    dismissalListeners.add(sync);
    return () => {
      dismissalListeners.delete(sync);
    };
  }, [accountKey]);

  const eligible = Boolean(
    !dismissed
      && account?.state === 'signed-in'
      && !account.billingUnavailable
      && planMediaEntitlement(account.plan) === 'not-included',
  );

  useEffect(() => {
    if (!eligible || viewedAccountRef.current === accountKey) return;
    viewedAccountRef.current = accountKey;
    reportEntitlementGateView(pageName, 'export_done_upsell', {
      studio_id: studioId,
      entry_id: entryId,
    });
  }, [eligible, accountKey, pageName, studioId, entryId]);

  if (!eligible) return null;

  const copy = STUDIO_COPY[studioId];

  function handleUpgrade() {
    const clickedId = entryId;
    // Straight to the console plans page, like the year-end upgrade links: no intermediate gate dialog.
    markCheckoutReturn(clickedId);
    routeGateUpgradeClick('opengame_export_upsell', clickedId, {
      locale,
      context: { studioId, modality: 'all' },
      recommendedPlan: 'plus',
      signedIn: true,
      report: destination => reportEntitlementGateClick(pageName, 'open_pricing', 'export_done_upsell', {
        studio_id: studioId,
        entry_id: clickedId,
        destination,
      }),
    });
    setEntryId(newCampaignEntryId());
  }

  function handleDismiss() {
    writeDismissed(accountKey);
  }

  return (
    <div
      className={className}
      role="status"
      data-testid="first-export-upsell-bar"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 'var(--motion-space-8)',
        padding: 'var(--motion-space-8) var(--motion-space-10)',
        marginTop: 'var(--motion-space-8)',
        borderRadius: 'var(--motion-radius-lg)',
        background: 'var(--motion-inset)',
        border: '1px solid var(--motion-border-subtle)',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--motion-space-2)', minWidth: 0, flex: '1 1 200px' }}>
        <strong style={{ fontSize: 'var(--motion-text-sm)', color: 'var(--motion-text)' }}>
          {t(copy.title)}
        </strong>
        <span style={{ fontSize: 'var(--motion-text-xs)', color: 'var(--motion-muted)' }}>
          {t(copy.subtitle)}
        </span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--motion-space-4)', flexShrink: 0 }}>
        <Button size="sm" variant="primary" type="button" onClick={handleUpgrade}>
          <RemixIcon name="sparkling-line" size={13} />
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
