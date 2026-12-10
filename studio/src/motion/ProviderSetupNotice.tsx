import { Button } from 'open-design-ui/button';
import { useToast } from '../hooks/useToast';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { AccountStatus, useAccountSignIn } from './AccountSettings';
import { useRef, useState, type ReactNode } from 'react';
import { newTrackingId } from './reporting';
import { MultimodalOfferCard, MultimodalUpgradeCard } from './MultimodalOfferCard';
import { useI18n } from '../i18n/I18n';
import type { StudioDestination } from './creativeStudios';
import { captureCurrentPlan, refreshEntitlementAfterCheckout } from './entitlementAttribution';
import { destinationTarget, reportCreativeClick } from './exploreTracking';
import { reportOfferClick, type OfferKind, type OfferVisit } from './offerTracking';
import { useSubscriptionOpener } from './useSubscriptionOpener';
import { RemixIcon } from '../icons/RemixIcons';
import { useGuestSignInHandler, withSignUpCredit } from './imageTouchpoints';
import { hasLiveSignInPerk, signInPerkText } from './signInPerks';
import { useBlackFridayActive } from './campaignAttribution';
import { yearEndFields } from './yearEndTracking';
import styles from './GenerationOffer.module.css';

export function ProviderSetupNotice({ message, children }: {
  message: string; children: ReactNode;
}) {
  return <div className="om-creation-setup om-provider-setup" role="status">
    <RemixIcon name="information-line" size={18} />
    <p className="om-muted">{message}</p>
    <div className="om-control-row">{children}</div>
  </div>;
}

function generationOfferCopy({ scene }: StudioDestination, kind: OfferKind) {
  if (scene.modality === 'image') return {
    title: '10 flagships unlimited up to 365 days',
    details: kind === 'upgrade' ? 'Year-End · Up to 60% off · Go from $7/mo' : 'Nano3, Seedream 5.5, Seedream 5.0 & more',
  };
  return {
    title: 'Year-End: up to 60% off annual plans',
    details: '10 flagships up to 365 days unlimited · Go from $7/mo',
  };
}

export function GenerationUpgradeNotice({ destination, onError, onUpgrade, visit }: { visit?: OfferVisit; destination: StudioDestination; onError: (message: string) => void; onUpgrade: () => void }) {
  const { t } = useI18n();
  const prevPlanRef = useRef<Promise<string | undefined> | undefined>(undefined);
  const subscription = useSubscriptionOpener(
    (element, attribution) => {
      reportCreativeClick('creative_studio', 'asset_create', element, destinationTarget(destination), attribution);
    },
    onError,
    checkout => {
      void refreshEntitlementAfterCheckout('creative_studio', checkout.hookId, checkout.entryId, prevPlanRef.current, onError, checkout);
    },
  );
  const trackedSubscription = {
    ...subscription,
    openSubscription: (...args: Parameters<typeof subscription.openSubscription>) => {
      prevPlanRef.current = captureCurrentPlan();
      return subscription.openSubscription(...args);
    },
  };
  const { title, details } = generationOfferCopy(destination, 'upgrade');
  return <MultimodalUpgradeCard
    subscription={trackedSubscription}
    visit={visit}
    model={destination.model ?? undefined}
    onUpgrade={onUpgrade}
    title={t(title)}
    details={t(details)}
    buttonLabel={t('Upgrade', undefined, 'generation offer')}
    manage
  />;
}

/**
 * Signed-out composer card (touchpoint ig_01). It states the sign-in perk instead of the paid Year-End pitch, and it
 * runs sign-ins started by the other image touchpoints.
 */
export function GenerationSignInNotice({ destination, onSignIn, visit }: { visit?: OfferVisit; destination: StudioDestination; onSignIn: () => void; freeModels?: string[] }) {
  const { t } = useI18n(), toast = useToast();
  const campaign = useBlackFridayActive();
  const { state, busy, action, trackBrowserSignIn } = useAccountSignIn(destination, toast.showToast);
  const retry = !state.account && state.error;
  // Signed out, the card states the sign-in perk for this studio (images: Nano, videos: HappyWan, others: both), never
  // the annual discount; the paid pitch is only a fallback while the perk is switched off in `signInPerks`.
  const modality = destination.scene.modality;
  const perkFocus = modality === 'image' ? 'image' as const : modality === 'video' ? 'video' as const : 'both' as const;
  const signInPerks = hasLiveSignInPerk(perkFocus);
  const offerCopy = generationOfferCopy(destination, 'sign_in');
  const title = !signInPerks ? t(offerCopy.title)
    : perkFocus === 'image' ? t('Sign in to generate images for free') : perkFocus === 'video' ? t('Sign in to generate videos for free') : t('Sign in to create for free');
  const details = signInPerks ? withSignUpCredit(signInPerkText(perkFocus, t), t) : t(offerCopy.details);
  const signedOut = state.account?.state === 'signed-out';
  useGuestSignInHandler(signedOut ? attribution => { onSignIn(); void action('login', attribution); } : null);
  // One entry per offer visit: the card is counted once per visit, so every sign-in from it joins that exposure.
  const [perkEntryId] = useState(newTrackingId);
  const perksVisit = visit && signInPerks
    ? { ...visit, fields: { ...visit.fields, ...yearEndFields('ig_01', { account: state.account, campaign }), ...(modality === 'image' || modality === 'video' || modality === 'audio' ? { modality } : {}), hook_id: 'studio_generate' as const, entry_id: perkEntryId } }
    : visit;
  const signInCard = (onClick: () => void) => <MultimodalOfferCard kind="sign_in" visit={state.account ? perksVisit : undefined} title={title} details={details}>
    <Button variant="plain" className={styles.signInButton} disabled={state.account ? busy : !state.error} onClick={onClick}>
      {t(retry ? 'Retry' : signInPerks ? 'Sign in with OpenDesign' : 'Sign in now')}
      <RemixIcon name={retry ? 'refresh-line' : 'arrow-right-up-line'} size={12} />
    </Button>
  </MultimodalOfferCard>;
  return <>
    {state.account ? <AccountStatus account={state.account} busy={busy} showToast={toast.showToast} onOpenBrowserSignIn={trackBrowserSignIn} renderSignIn={() => signInCard(() => {
        onSignIn();
        void action('login', perksVisit && reportOfferClick(perksVisit, 'sign_in', destination.model));
      })}
      action={name => { if (name === 'login') onSignIn(); return action(name); }} />
      : signInCard(() => void state.refresh())}
    <StudioToastViewport {...toast} />
  </>;
}
