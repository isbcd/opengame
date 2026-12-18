import { currentProductId } from '../../../shared/product-identity';
import { safeLocalStorage } from '../utils/safeStorage';
import './signupGrant.css';
import { useEffect, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { defaultSignupGrantImageModel } from '../../../shared/signup-grant';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { startSignupGrantLogin } from './accountLogin';
import { reportEntitlementGateView } from './pageTracking';
import { newTrackingId } from './reporting';
import { useSignupGrantOffer } from './useSignupGrantOffer';
import styles from './SidebarLoginBonusCard.module.css';

const dismissedUntilKey = `${currentProductId()}:signup-grant-card-dismissed-until`;
const delayMs = 2000;
const dismissalMs = 7 * 24 * 60 * 60 * 1000;

export function SidebarLoginBonusCard({ guest, oneTapSettled, page }: { guest: boolean; oneTapSettled: boolean; page: Parameters<typeof reportEntitlementGateView>[0] }) {
  const { t } = useI18n();
  const offer = useSignupGrantOffer(guest);
  const [visible, setVisible] = useState(false);
  const [entryId] = useState(newTrackingId);
  const showCard = guest && visible && oneTapSettled && Boolean(defaultSignupGrantImageModel(offer));

  useEffect(() => {
    if (showCard) reportEntitlementGateView(page, 'explore_grant_float_card', { entry_id: entryId });
  }, [showCard, entryId, page]);

  useEffect(() => {
    let dismissedUntil = 0;
    try {
      dismissedUntil = Number(safeLocalStorage()?.getItem(dismissedUntilKey));
    } catch (error) {
      console.debug('Card dismissal unavailable', error instanceof Error ? error.name : 'unknown');
    }
    if (!guest || dismissedUntil > Date.now()) return;
    const timer = window.setTimeout(() => setVisible(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [guest]);

  if (!showCard) return null;

  const imageIds = offer?.models.filter(rule => rule.requestKind === 'image_generations')
    .map(rule => rule.modelId ?? rule.publicModelId) ?? [];
  const families = [
    imageIds.some(id => /^gpt-image-2\.6(?:-|$)/.test(id)) && 'GPT Image 2.6',
    imageIds.some(id => /^seedream(?:-|$)/.test(id)) && 'Seedream',
  ].filter(Boolean).join(' / ');

  const dismiss = () => {
    try {
      safeLocalStorage()?.setItem(dismissedUntilKey, String(Date.now() + dismissalMs));
    } catch (error) {
      console.debug('Card dismissal not persisted', error instanceof Error ? error.name : 'unknown');
    }
    setVisible(false);
  };

  return (
    <section className={styles.card} aria-label={t('Sign in for ~5 free images')} data-testid="sidebar-login-bonus-card">
      <IconButton type="button" className={styles.dismiss} aria-label={t('Dismiss')} onClick={dismiss}
        icon={<RemixIcon name="close-line" size={16} />} />
      <div className={styles.body}>
        <h3 className={styles.title}>{t('Sign in for ~5 free images')}</h3>
        {families && <span className={styles.models}>{t('Supports {models}', { models: families })}</span>}
      </div>
      <Button variant="plain" type="button" className={styles.cta}
        onClick={() => void startSignupGrantLogin('explore_grant_float_card', page, entryId)}>
        <span>{t('Go to sign in')}</span><RemixIcon name="arrow-right-line" size={13} className={styles.ctaArrow} />
      </Button>
    </section>
  );
}
