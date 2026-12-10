import { useState, type MouseEvent } from 'react';
import { Button } from 'open-design-ui/button';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { useBlackFridayActive } from './campaignAttribution';
import type { CreativePage } from './exploreTracking';
import { gatewayRequest } from './gatewayClient';
import { newTrackingId } from './reporting';
import { hasLiveSignInPerk, signInPerkText } from './signInPerks';
import { notifyProvidersChanged } from './useProviderDirectory';
import { YearEndExposure, interactionMethod, reportYearEndClick, reportYearEndView, yearEndExposureKey, yearEndFields } from './yearEndTracking';
import styles from './SidebarSignIn.module.css';

/**
 * Signed-out sidebar entries, placed where the model sites put theirs:
 * - ig_09, the empty task list: work and history sync after sign-in;
 * - ig_10, the bottom-left card (in place of the annual offer, which signed-out visitors do not see): the either-or
 *   sign-in perk.
 * Exposure, click and the sign-in request share one `entry_id` under hook `header_signin`.
 */
type SidebarTouchpoint = 'ig_09' | 'ig_10';

async function startSidebarSignIn(entryId: string) {
  try {
    const started = await gatewayRequest<{ state?: string; errorCode?: string }>('settings/account/login', 'POST', { hookId: 'header_signin', entryId });
    if (started?.errorCode && started.state !== 'authorizing' && started.state !== 'signed-in') throw new Error(started.errorCode);
  } finally {
    notifyProvidersChanged();
    window.dispatchEvent(new Event('motion:account-changed'));
  }
}

function useSidebarSignIn(touchpoint: SidebarTouchpoint, trackingPage: CreativePage, onFailure?: () => void) {
  const campaign = useBlackFridayActive();
  const [entryId, setEntryId] = useState(newTrackingId);
  const fields = yearEndFields(touchpoint, { account: { state: 'signed-out' }, campaign });
  const exposure = <YearEndExposure exposureKey={yearEndExposureKey(fields, `sidebar|${entryId}`)} report={() =>
    reportYearEndView(trackingPage, 'sidebar', 'sign_in', { ...fields, hook_id: 'header_signin', entry_id: entryId })} />;
  const signIn = (event: MouseEvent<HTMLElement>) => {
    const clickedId = entryId;
    reportYearEndClick(trackingPage, 'sidebar', 'sign_in', { ...fields, hook_id: 'header_signin', entry_id: clickedId,
      destination: 'sign_in', interaction_method: interactionMethod(event) });
    void startSidebarSignIn(clickedId).catch(() => onFailure?.());
    window.setTimeout(() => setEntryId(newTrackingId()), 0);
  };
  return { exposure, signIn };
}

/** ig_09: the empty task list of a signed-out visitor. */
export function SidebarTasksSignIn({ trackingPage, onFailure }: { trackingPage: CreativePage; onFailure?: () => void }) {
  const { t } = useI18n();
  const { exposure, signIn } = useSidebarSignIn('ig_09', trackingPage, onFailure);
  return <div className={styles.tasks} data-touchpoint="ig_09">
    {exposure}
    <p className={styles.tasksText}>{t('Sign in to sync your work and history')}</p>
    <Button variant="plain" type="button" className={styles.tasksCta} data-testid="sidebar-tasks-sign-in" onClick={signIn}>
      <RemixIcon name="login-box-line" size={13} />
      {t('Sign in now')}
    </Button>
  </div>;
}

/** ig_10: the bottom-left card of a signed-out visitor. Hidden when the perk is not live. */
export function SidebarSignInCard({ trackingPage, onFailure }: { trackingPage: CreativePage; onFailure?: () => void }) {
  const { t } = useI18n();
  const { exposure, signIn } = useSidebarSignIn('ig_10', trackingPage, onFailure);
  if (!hasLiveSignInPerk('both')) return null;
  return <Button variant="plain" type="button" className={styles.card} data-touchpoint="ig_10" data-testid="sidebar-sign-in-card" onClick={signIn}>
    {exposure}
    <span className={styles.cardIcon} aria-hidden="true"><RemixIcon name="login-box-line" size={14} /></span>
    <span className={styles.cardCopy}>
      <span className={styles.cardTitle}>{t('Sign in / Sign up')}<span className={styles.badge}>{t('Free trial')}</span></span>
      <span className={styles.cardPerk}>{signInPerkText('both', t)}</span>
    </span>
    <RemixIcon name="arrow-right-s-line" size={14} className={styles.chevron} />
  </Button>;
}
