import { Button } from 'open-design-ui/button';
import { useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useI18n } from '../i18n/I18n';
import { useToast } from '../hooks/useToast';
import { RemixIcon } from '../icons/RemixIcons';
import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import { BrandLogo } from '../../../packages/design-system/react/BrandLogo';
import { send, slugField } from './reporting';
import { queueSuperAgentHandoff } from './superAgentHandoff';
import { modelHubCards, type ModelHubCardMeta } from './modelHubCards';
import { useAccountSignIn } from './AccountSettings';
import { resolveNanoBananaTicketAudience, type NanoBananaTicketAudience } from './nanoBananaPromoAudience';
import { useRotatingIndex } from './HomePromptBox';
import { ExploreBlackFridayHero } from './ExploreBlackFridayHero';
import { HomeModelGrid } from './HomeModelGrid';
import { HorizontalRail } from './HorizontalRail';
import type { StudioDestination } from './creativeStudios';
import happyWanPreviewVideo from './model-hubs/hellowan/explore-featured-happywan.mp4?no-inline';
import happyWanWordmark from './model-hubs/hellowan/wordmark.webp';
import nanoBananaHeroVideo from './model-hubs/nano-banana-3/explore-featured-nano-banana-3.mp4?no-inline';
import nanoBananaHeroPoster from './model-hubs/nano-banana-3/hero-car.webp';
import seedancePreviewVideo from './model-hubs/seedance-2-5/explore-featured-seedance-2-5.mp4?no-inline';
import seedanceWordmark from './model-hubs/seedance-2-5/wordmark.webp';
import './homeLanding.css';

/** Rotating hint words in the Agent box, one per kind of work, like a search box's placeholder. */
const AGENT_HINTS: { text: string; mode: NonNullable<SuperAgentHandoffPayload['mode']> }[] = [
  { text: 'Make a Mario-style 2D platformer', mode: 'game' },
  { text: 'A 15-second launch video for my product', mode: 'motion' },
  { text: 'A landing page for a coffee shop', mode: 'website' },
  { text: 'A poster for a weekend music festival', mode: 'image' },
  { text: 'A match-3 puzzle with fruit', mode: 'game' },
  { text: 'A 10-slide pitch deck for my startup', mode: 'deck' },
];

/**
 * The general Agent entry: type a brief and send it straight into a new Super Agent chat. Sending an empty box
 * prefills the hint shown instead (never sends it), so the visitor can adjust it first.
 */
function AgentCard({ onSubmit }: { onSubmit: (handoff: SuperAgentHandoffPayload) => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState('');
  const hint = AGENT_HINTS[useRotatingIndex(AGENT_HINTS.length)];
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    const prompt = draft.trim();
    onSubmit(prompt
      ? { prompt, newChat: true, autoSend: true, interactionTrack: 'creative-align', supportsChoiceCard: true }
      : { prompt: t(hint.text), mode: hint.mode, newChat: true, autoSend: false, interactionTrack: 'direct', supportsChoiceCard: false });
    setDraft('');
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  };
  return (
    <form className="om-home-card om-home-agent" onSubmit={submit}>
      <span className="om-home-agent-brand"><BrandLogo variant="editor" /></span>
      <span className="om-home-agent-tagline">{t('Create anything')}</span>
      <div className="om-home-agent-prompt">
        <textarea className="om-home-agent-input" aria-label={t('Create anything')} placeholder={t(hint.text)} rows={3}
          value={draft} onChange={event => setDraft(event.target.value)} onKeyDown={onKeyDown} />
        <Button variant="plain" type="submit" className="om-home-agent-go" aria-label={t('Send')}><RemixIcon name="arrow-right-line" size={16} /></Button>
      </div>
    </form>
  );
}

function NanoBananaPromoBadge({
  audience,
  busy,
  onClick,
}: {
  audience: NanoBananaTicketAudience;
  busy: boolean;
  onClick: () => void;
}) {
  const { t, locale } = useI18n();
  const isGuest = audience === 'guest';
  const prefix = isGuest ? t('Sign up & get') : t('New user gift');
  const highlight = t('100 free');
  const suffix = locale === 'en' ? 'credits' : t('credits_label');
  const spacer = locale === 'zh-CN' || locale === 'ja' ? '' : ' ';

  return (
    <Button
      variant="plain"
      type="button"
      className="om-home-nb3-badge"
      data-audience={audience}
      disabled={isGuest && busy}
      onClick={event => {
        event.stopPropagation();
        onClick();
      }}
    >
      <svg className="om-home-nb3-badge-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="8" width="18" height="4" rx="1" />
        <path d="M12 8v13" />
        <path d="M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7" />
        <path d="M7.5 8a2.5 2.5 0 0 1 0-5A4.8 8 0 0 1 12 8a4.8 8 0 0 1 4.5-5 2.5 2.5 0 0 1 0 5" />
      </svg>
      <span className="om-home-nb3-badge-text">
        <span>{prefix}{spacer}</span>
        <strong className="om-home-nb3-badge-highlight">{highlight}</strong>
        <span>{spacer}{suffix}</span>
      </span>
    </Button>
  );
}

function NanoBananaFeaturedCard({ hub, active, onOpen }: { hub: ModelHubCardMeta; active: boolean; onOpen: () => void }) {
  const toast = useToast();
  const accountSignIn = useAccountSignIn('account', toast.showToast);
  const ticketAudience = resolveNanoBananaTicketAudience(accountSignIn.state.account);

  return (
    <div
      className="om-home-card om-home-studio om-home-model om-home-model-featured"
      data-hub={hub.id}
    >
      <Button
        variant="plain"
        type="button"
        className="om-home-model-featured-trigger"
        aria-label={hub.title}
        onClick={onOpen}
      >
        <img
          className="om-home-model-featured-art"
          src={nanoBananaHeroPoster}
          alt=""
          loading="eager"
        />
        {active && (
          <video
            className="om-home-model-featured-art"
            src={nanoBananaHeroVideo}
            poster={nanoBananaHeroPoster}
            autoPlay
            loop
            muted
            playsInline
            preload="metadata"
            aria-hidden="true"
          />
        )}
        <span className="om-home-model-featured-body">
          <span className="om-home-model-featured-brand" aria-hidden="true">
            <BrandLogo variant="editor" compact />
          </span>
          <strong className="om-home-model-featured-title" lang="en">{hub.title}</strong>
        </span>
      </Button>
      {ticketAudience && (
        <NanoBananaPromoBadge
          audience={ticketAudience}
          busy={accountSignIn.busy}
          onClick={() => {
            if (ticketAudience === 'guest') {
              void accountSignIn.action('login');
            } else {
              onOpen();
            }
          }}
        />
      )}
    </div>
  );
}

function HappyWanFeaturedCard({ hub, active, onOpen }: { hub: ModelHubCardMeta; active: boolean; onOpen: () => void }) {
  return (
    <Button
      variant="plain"
      type="button"
      className="om-home-card om-home-studio om-home-model om-home-model-hellowan"
      data-hub={hub.id}
      aria-label={hub.title}
      onClick={onOpen}
    >
      <img className="om-home-hellowan-art" src={hub.poster} alt="" loading="lazy" />
      {active && (
        <video
          className="om-home-hellowan-video"
          src={happyWanPreviewVideo}
          poster={hub.poster}
          autoPlay
          loop
          muted
          playsInline
          preload="metadata"
          aria-hidden="true"
        />
      )}
      <span className="om-home-hellowan-lockup" aria-hidden="true">
        <span className="om-home-hellowan-brand">
          <BrandLogo variant="editor" compact />
        </span>
        <img className="om-home-hellowan-wordmark" src={happyWanWordmark} alt="" />
      </span>
    </Button>
  );
}

const SEEDANCE_CARD_POSTER = 'https://static-public-media.higgsfield.ai/katana-presets/ca5b7b18-27be-487c-9cd2-f31a745e7973.webp';

function SeedanceFeaturedCard({ hub, active, onOpen }: { hub: ModelHubCardMeta; active: boolean; onOpen: () => void }) {
  return (
    <Button
      variant="plain"
      type="button"
      className="om-home-card om-home-studio om-home-model om-home-model-seedance"
      data-hub={hub.id}
      aria-label={hub.title}
      onClick={onOpen}
    >
      <img className="om-home-seedance-art" src={SEEDANCE_CARD_POSTER} alt="" loading="lazy" />
      {active && (
        <video
          className="om-home-seedance-video"
          src={seedancePreviewVideo}
          poster={SEEDANCE_CARD_POSTER}
          autoPlay
          loop
          muted
          playsInline
          preload="metadata"
          aria-hidden="true"
        />
      )}
      <span className="om-home-seedance-lockup" aria-hidden="true">
        <span className="om-home-seedance-brand">
          <BrandLogo variant="editor" compact />
        </span>
        <img className="om-home-seedance-wordmark" src={seedanceWordmark} alt="" />
      </span>
    </Button>
  );
}

function ModelHubCard({ hub, active, onOpen }: { hub: ModelHubCardMeta; active: boolean; onOpen: () => void }) {
  const { t } = useI18n();
  if (hub.id === 'nano-banana-3') {
    return <NanoBananaFeaturedCard hub={hub} active={active} onOpen={onOpen} />;
  }
  if (hub.id === 'happywan') {
    return <HappyWanFeaturedCard hub={hub} active={active} onOpen={onOpen} />;
  }
  if (hub.id === 'seedance-2-5') {
    return <SeedanceFeaturedCard hub={hub} active={active} onOpen={onOpen} />;
  }
  return (
    <Button variant="plain" type="button" className="om-home-card om-home-studio om-home-model" data-hub={hub.id} onClick={onOpen}>
      <img src={hub.poster} alt="" loading="lazy" />
      <span className="om-home-studio-label om-home-model-label">
        <small>{t(hub.vendor)}</small>
        <span>{t(hub.title)}<RemixIcon name="arrow-right-up-line" size={14} /></span>
      </span>
    </Button>
  );
}

/** The landscape home page: the campaign hero beside the Agent entry, the model hubs, optional editorial slot, then the model grid. */
export function HomeLanding({ showCampaignHero, heroRenderedExternally = false, active, onExpireCampaign, onMarkHeroCheckoutReturn, onMarkGridCheckoutReturn, onOpenModelHub, onOpenAgent, onOpenModel, afterModelsSlot }: {
  /** The Black Friday hero shows while the campaign runs and the visitor has not dismissed it. */
  showCampaignHero: boolean;
  /** When Explore renders the full-bleed Year-End arcade hero above HomeLanding, omit the duplicate top hero row. */
  heroRenderedExternally?: boolean;
  active: boolean;
  onExpireCampaign: () => void;
  onMarkHeroCheckoutReturn?: (entryId: string) => void;
  onMarkGridCheckoutReturn?: (entryId: string) => void;
  onOpenModelHub: (id: string) => void;
  onOpenAgent: () => void;
  /** Opens the image or video editor with a model already picked. */
  onOpenModel: (target: StudioDestination) => void;
  /** Optional shelf rendered directly below the featured model strip (e.g. PR #747 Hot Games remix rail). */
  afterModelsSlot?: ReactNode;
}) {
  const { t } = useI18n();
  const track = (extra: Record<string, string>) =>
    send('ui_click', { page_name: 'explore', area: 'explore_featured', element: 'open_studio', ...extra });

  return (
    <div className="om-home-landing">
      {!heroRenderedExternally && (
        <div className="om-home-row om-home-row-hero" data-campaign={showCampaignHero || undefined}>
          {showCampaignHero && <div className="om-home-campaign">
            <ExploreBlackFridayHero active={active} onExpire={onExpireCampaign} onMarkCheckoutReturn={onMarkHeroCheckoutReturn} />
          </div>}
          <AgentCard onSubmit={handoff => {
            // nav_target must be a hyphenated slug: an event with an invalid field is dropped whole.
            track({ ...slugField('studio_id', handoff.mode ?? 'agent'), nav_target: 'super-agent' } as Record<string, string>);
            queueSuperAgentHandoff(handoff);
            onOpenAgent();
          }} />
        </div>
      )}
      <section className="om-home-row-studios-section" aria-label={t('Models')}>
        <HorizontalRail label="Models" className="om-home-row-studios-rail" viewportClassName="om-home-row om-home-row-studios">
          {modelHubCards.map(hub => (
            <ModelHubCard key={hub.id} hub={hub} active={active} onOpen={() => { track({ ...slugField('hub_id', hub.id), nav_target: 'model-hub' } as Record<string, string>); onOpenModelHub(hub.id); }} />
          ))}
        </HorizontalRail>
      </section>
      {afterModelsSlot}
      <HomeModelGrid active={active} showCampaign={showCampaignHero} onExpireCampaign={onExpireCampaign} onMarkCheckoutReturn={onMarkGridCheckoutReturn} onNavigate={onOpenModel} />
    </div>
  );
}
