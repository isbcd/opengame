import { useEffect, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { defaultSignupGrantImageModel, type SignupGrantOffer } from '../../../shared/signup-grant';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { openEntitlementModal } from './entitlementModalBus';
import styles from './SidebarLoginBonusCard.module.css';

const DISMISSED_UNTIL_KEY = 'opengame.signup-grant-card.dismissed-until';
const DISMISSAL_MS = 7 * 24 * 60 * 60 * 1000;
const SHOW_DELAY_MS = 2_000;

function readDismissedUntil(): number {
  try {
    const expiry = Number(window.localStorage.getItem(DISMISSED_UNTIL_KEY));
    return Number.isFinite(expiry) && expiry <= Date.now() + DISMISSAL_MS ? expiry : 0;
  } catch {
    return 0;
  }
}

export function SidebarLoginBonusCard({
  guest, oneTapSettled, offer,
}: { guest: boolean; oneTapSettled: boolean; offer?: SignupGrantOffer }) {
  const { t } = useI18n();
  const eligible = guest && Boolean(defaultSignupGrantImageModel(offer));
  const [dismissedUntil, setDismissedUntil] = useState(readDismissedUntil);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setReady(false);
    if (!eligible) return;
    const timeout = window.setTimeout(
      () => setReady(true),
      Math.max(SHOW_DELAY_MS, dismissedUntil - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [eligible, dismissedUntil]);
  if (!eligible || !oneTapSettled || !ready || dismissedUntil > Date.now()) return null;

  function dismiss() {
    const expiry = Date.now() + DISMISSAL_MS;
    setDismissedUntil(expiry);
    try {
      window.localStorage.setItem(DISMISSED_UNTIL_KEY, String(expiry));
    } catch {
      // Keep this dismissal for the current page when browser storage is unavailable.
    }
  }

  return (
    <section className={styles.card} aria-label={t('Sign in for free images')} data-testid="sidebar-login-bonus-card">
      <IconButton variant="ghost" size="sm" className={styles.dismiss} aria-label={t('Close')}
        onClick={dismiss} icon={<RemixIcon name="close-line" size={16} />} />
      <div className={styles.body}><h3 className={styles.title}>{t('Sign in for free images')}</h3></div>
      <Button variant="plain" type="button" className={styles.cta}
        onClick={() => openEntitlementModal({ mode: 'guest', hookId: 'header_signin' })}>
        <span>{t('Go to sign in')}</span><RemixIcon name="arrow-right-line" size={13} className={styles.ctaArrow} />
      </Button>
    </section>
  );
}
