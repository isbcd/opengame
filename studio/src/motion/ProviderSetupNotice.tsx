import { Button } from 'open-design-ui/button';
import { useToast } from '../hooks/useToast';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { AccountStatus, useAccountSignIn } from './AccountSettings';
import { useRef, type ReactNode } from 'react';
import { MultimodalOfferCard, MultimodalUpgradeCard } from './MultimodalOfferCard';
import { useI18n } from '../i18n/I18n';
import { isHappyWanModel } from './happyWanModel';
import { useHappyWanSignInPerk } from './HappyWanOffer';
import type { StudioDestination } from './creativeStudios';
import { captureCurrentPlan, refreshEntitlementAfterCheckout } from './entitlementAttribution';
import { destinationTarget, reportCreativeClick } from './exploreTracking';
import { reportOfferClick, type OfferKind, type OfferVisit } from './offerTracking';
import { useSubscriptionOpener } from './useSubscriptionOpener';
import { RemixIcon } from '../icons/RemixIcons';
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

function generationOfferCopy({ scene, model }: StudioDestination, kind: OfferKind) {
  // HappyWan's own capabilities (catalogue `account:happywan`) and the plan that runs it.
  if (scene.modality === 'video' && isHappyWanModel(model)) return {
    title: 'HappyWan: up to 1080p and 30s per clip',
    details: 'Plus and above · Year-End annual up to 60% off',
  };
  if (scene.modality === 'image') return {
    title: '10 flagships unlimited up to 365 days',
    details: kind === 'upgrade' ? 'Year-End · Up to 60% off · Go from $7/mo' : 'Nano3, Seedream 5.5, Seedream 5.0 & more',
  };
  return {
    title: 'Year-End: up to 60% off annual plans',
    details: '10 flagships up to 365 days unlimited · Go from $7/mo',
  };
}

/**
 * hw_03 · HappyWan options beyond HappyWan Lite (for example 1080p or 30 s) chosen by a plan without video:
 * the card names them in its title and reports itself as touchpoint hw_03.
 */
function happyWanOptionsCopy(options: readonly string[] | undefined, t: ReturnType<typeof useI18n>['t']) {
  if (!options?.length) return undefined;
  return { title: t('HappyWan {options} needs Plus or above', { options: options.join(' · ') }), touchpoint: { touchpoint_id: 'hw_03' as const, offer_variant: 'needs_plus' as const } };
}

export function GenerationUpgradeNotice({ destination, onError, onUpgrade, visit, happyWanOptions }: { visit?: OfferVisit; destination: StudioDestination; onError: (message: string) => void; onUpgrade: () => void; happyWanOptions?: readonly string[] }) {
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
  const options = happyWanOptionsCopy(happyWanOptions, t);
  return <MultimodalUpgradeCard
    subscription={trackedSubscription}
    visit={visit}
    model={destination.model ?? undefined}
    onUpgrade={onUpgrade}
    touchpoint={options?.touchpoint}
    title={options?.title ?? t(title)}
    details={t(details)}
    buttonLabel={t('Upgrade', undefined, 'generation offer')}
    manage
  />;
}

export function GenerationSignInNotice({ destination, onSignIn, visit, modelId }: { visit?: OfferVisit; destination: StudioDestination; onSignIn: () => void; /** The model the composer resolved (a restored draft can differ from the route's). */ modelId?: string }) {
  const { t } = useI18n(), toast = useToast();
  const { state, busy, action, trackBrowserSignIn } = useAccountSignIn(destination, toast.showToast);
  const retry = !state.account && state.error;
  const { title, details } = generationOfferCopy(destination, 'sign_in');
  const perk = useHappyWanSignInPerk();
  // hw_03 for a guest on HappyWan: the card offers the sign-in perk, whatever options are chosen; no plan or discount yet.
  const happyWanGuest = destination.scene.modality === 'video' && isHappyWanModel(modelId ?? destination.model);
  const options = happyWanGuest
    ? { title: perk.videos, details: t('Up to 1080p and 30s per clip'), touchpoint: { touchpoint_id: 'hw_03' as const, offer_variant: 'sign_in_first' as const } }
    : undefined;
  const signInCard = (onClick: () => void) => <MultimodalOfferCard kind="sign_in" visit={state.account ? visit : undefined} touchpoint={options?.touchpoint} title={options?.title ?? t(title)} details={options?.details ?? t(details)}>
    <Button variant="plain" className={styles.signInButton} disabled={state.account ? busy : !state.error} onClick={onClick}>
      {t(retry ? 'Retry' : 'Sign in now')}
      <RemixIcon name={retry ? 'refresh-line' : 'arrow-right-up-line'} size={12} />
    </Button>
  </MultimodalOfferCard>;
  return <>
    {state.account ? <AccountStatus account={state.account} busy={busy} showToast={toast.showToast} onOpenBrowserSignIn={trackBrowserSignIn} renderSignIn={() => signInCard(() => {
        onSignIn();
        void action('login', visit && reportOfferClick(visit, 'sign_in', destination.model, 'sign_in', options?.touchpoint));
      })}
      action={name => { if (name === 'login') onSignIn(); return action(name); }} />
      : signInCard(() => void state.refresh())}
    <StudioToastViewport {...toast} />
  </>;
}
