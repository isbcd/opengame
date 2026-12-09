import { Button } from 'open-design-ui/button';
import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { GameCard } from '../../../shared/game-contract';
import { useI18n } from '../i18n/I18n';
import { useToast } from '../hooks/useToast';
import { RemixIcon } from '../icons/RemixIcons';
import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import { BrandLogo } from '../../../packages/design-system/react/BrandLogo';
import { send, slugField } from './reporting';
import { queueSuperAgentHandoff } from './superAgentHandoff';
import { modelHubs } from './modelHubs';
import { useAccountSignIn } from './AccountSettings';
import { useRotatingIndex } from './HomePromptBox';
import { ExploreBlackFridayHero } from './ExploreBlackFridayHero';
import { HomeModelGrid } from './HomeModelGrid';
import { sortHomeGames } from './HomeGameShelf';
import { HorizontalRail } from './HorizontalRail';
import { bundledGames, communityGames, coverUrl, gameApi, isMarketGame } from './game/gameCatalog';
import { LEADERBOARD_IP_EXCLUDED } from './game/gameLeaderboardData';
import { detectDefaultTrendRegion } from './game/gameMarketTrends';
import { localizedGameTitle } from './game/gameSuperAgent';
import type { StudioDestination } from './creativeStudios';
import happyWanPreviewVideo from './model-hubs/hellowan/preview.mp4?no-inline';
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
      ? { prompt, newChat: true, autoSend: true }
      : { prompt: t(hint.text), mode: hint.mode, newChat: true, autoSend: false });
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

const NANO_BANANA_CARD_COPY = {
  promo: 'Sign up to get 100 free Nano Banana 3 generations',
  subtitle: 'Native 8K game characters with real layer split & clean Alpha',
} as const;

const NANO_BANANA_SHOWCASE_URLS = [
  'https://banana3.live/showcase/aesthetic/nb3-159.webp',
  'https://banana3.live/showcase/aesthetic/nb3-210.webp',
  'https://banana3.live/showcase/aesthetic/nb3-174.webp',
  'https://banana3.live/showcase/aesthetic/nb3-213.webp',
  'https://banana3.live/showcase/aesthetic/nb3-231.webp',
  'https://banana3.live/showcase/aesthetic/nb3-166.webp',
] as const;
const NANO_BANANA_INTERVAL_MS = 3800;

function NanoBananaFeaturedCard({ hub, active, onOpen }: { hub: typeof modelHubs[number]; active: boolean; onOpen: () => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const accountSignIn = useAccountSignIn('account', toast.showToast);
  const showSignUpPromo = accountSignIn.state.account?.state === 'signed-out';
  const slides = useMemo(() => [hub.poster, ...NANO_BANANA_SHOWCASE_URLS], [hub.poster]);
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (!active || paused || slides.length <= 1) return;
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const timer = window.setInterval(() => {
      setIndex(prev => (prev + 1) % slides.length);
    }, NANO_BANANA_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [active, paused, slides.length]);

  const safeIndex = index % slides.length;
  return (
    <div
      className="om-home-card om-home-studio om-home-model om-home-model-featured"
      data-hub={hub.id}
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <Button
        variant="plain"
        type="button"
        className="om-home-model-featured-trigger"
        aria-label={hub.title}
        onClick={onOpen}
      >
        {slides.map((src, slideIndex) => (
          <img
            key={src}
            className="om-home-model-featured-art"
            src={src}
            alt=""
            loading={slideIndex === 0 ? 'eager' : 'lazy'}
            data-active={slideIndex === safeIndex || undefined}
            data-hero={slideIndex === 0 || undefined}
          />
        ))}
        <span className="om-home-model-featured-body">
          <strong className="om-home-model-featured-title" lang="en">{hub.title}</strong>
          <span className="om-home-model-featured-subtitle">{t(NANO_BANANA_CARD_COPY.subtitle)}</span>
        </span>
      </Button>
      {showSignUpPromo && (
        <Button
          variant="plain"
          type="button"
          className="om-home-model-featured-promo"
          disabled={accountSignIn.busy}
          onClick={event => {
            event.stopPropagation();
            void accountSignIn.action('login');
          }}
        >
          <svg className="om-home-model-featured-promo-icon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M19 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0 0 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5" />
            <path d="M17 14h.01" />
          </svg>
          <span className="om-home-model-featured-promo-text">{t(NANO_BANANA_CARD_COPY.promo)}</span>
          <RemixIcon name="arrow-right-line" size={11} />
        </Button>
      )}
    </div>
  );
}

function HappyWanFeaturedCard({ hub, active, onOpen }: { hub: typeof modelHubs[number]; active: boolean; onOpen: () => void }) {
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
        <span className="om-home-hellowan-title" lang="en">
          <svg className="om-home-hellowan-bars" width="34" height="34" viewBox="0 0 36 36" fill="none">
            <path
              fill="currentColor"
              d="M19.8 17.1 L14.4 5.2 C14.1 4.5 14.7 3.8 15.5 4.0 L19.6 4.9 C20.3 5.1 20.8 5.7 20.8 6.4 L20.9 16.5 Z M21.4 16.5 L26.2 9.9 C26.6 9.3 27.5 9.3 28.0 9.8 L30.0 12.1 C30.5 12.7 30.3 13.6 29.6 14.0 L22.2 17.6 Z M22.5 18.4 L31.2 18.8 C31.9 18.8 32.5 19.5 32.4 20.2 L31.9 22.9 C31.8 23.6 31.0 24.0 30.3 23.7 L22.0 19.6 Z M21.0 20.1 L25.5 29.8 C25.8 30.5 25.3 31.3 24.5 31.4 L20.2 32.0 C19.5 32.1 18.8 31.5 18.8 30.8 L19.5 20.2 Z M18.3 19.9 L10.6 29.8 C10.1 30.5 9.1 30.6 8.5 30.1 L4.8 27.1 C4.2 26.6 4.2 25.6 4.9 25.1 L17.3 18.8 Z M17.5 17.7 L4.7 16.2 C3.9 16.1 3.4 15.3 3.6 14.6 L4.9 10.6 C5.2 9.8 6.1 9.5 6.8 9.8 L18.3 16.5 Z"
            />
          </svg>
          <span>{hub.title}</span>
        </span>
      </span>
    </Button>
  );
}

function ModelHubCard({ hub, active, onOpen }: { hub: typeof modelHubs[number]; active: boolean; onOpen: () => void }) {
  const { t } = useI18n();
  if (hub.kind === 'nano-banana-3') {
    return <NanoBananaFeaturedCard hub={hub} active={active} onOpen={onOpen} />;
  }
  if (hub.id === 'happy-wan') {
    return <HappyWanFeaturedCard hub={hub} active={active} onOpen={onOpen} />;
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

const GAME_SPOTLIGHT_LIMIT = 6;
const GAME_SPOTLIGHT_INTERVAL_MS = 3600;

function GameTemplateCarouselCard({ active, onOpenGame, onRemixGame }: {
  active: boolean;
  onOpenGame: (gameId: string) => void;
  onRemixGame: (game: GameCard, localizedTitle: string) => void;
}) {
  const { t, locale } = useI18n();
  const [catalog, setCatalog] = useState<GameCard[]>(() => [...communityGames, ...bundledGames]);
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    let mounted = true;
    void gameApi.catalog()
      .then(({ games }) => {
        if (mounted && games.length) setCatalog([...communityGames, ...games]);
      })
      .catch(() => {});
    return () => { mounted = false; };
  }, []);

  const region = useMemo(() => detectDefaultTrendRegion(locale), [locale]);
  const slides = useMemo(() => {
    const eligible = catalog.filter(game => isMarketGame(game) && Boolean(coverUrl(game)) && !LEADERBOARD_IP_EXCLUDED.has(game.id));
    return sortHomeGames(eligible, region).ordered.slice(0, GAME_SPOTLIGHT_LIMIT);
  }, [catalog, region]);

  const count = slides.length;
  const safeIndex = count ? index % count : 0;
  const current = slides[safeIndex];

  useEffect(() => {
    if (!active || paused || count <= 1) return;
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const timer = window.setInterval(() => {
      setIndex(prev => (prev + 1) % count);
    }, GAME_SPOTLIGHT_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [active, paused, count]);

  if (!current) return null;

  const currentTitle = localizedGameTitle(current, locale);

  return (
    <div
      className="om-home-card om-home-studio om-home-game-spotlight"
      data-game-id={current.id}
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <Button
        variant="plain"
        type="button"
        className="om-home-game-spotlight-trigger"
        onClick={() => onOpenGame(current.id)}
      >
        {slides.map((game, slideIndex) => {
          const src = coverUrl(game);
          if (!src) return null;
          return (
            <img
              key={game.id}
              className="om-home-game-spotlight-art"
              src={src}
              alt=""
              loading={slideIndex === 0 ? 'eager' : 'lazy'}
              data-active={slideIndex === safeIndex || undefined}
              data-portrait={game.orientation === 'portrait' ? 'true' : undefined}
            />
          );
        })}
        <span className="om-home-game-spotlight-badge">
          <RemixIcon name="gamepad-line" size={12} />
          <span>{t('Game templates')}</span>
        </span>
        <span className="om-home-studio-label om-home-model-label om-home-game-spotlight-label">
          <span>{currentTitle}</span>
        </span>
      </Button>
      <Button
        variant="plain"
        type="button"
        className="om-home-game-spotlight-remix"
        onClick={event => {
          event.stopPropagation();
          onRemixGame(current, currentTitle);
        }}
      >
        <RemixIcon name="sparkling-line" size={13} />
        <span>{t('Remix')}</span>
      </Button>
    </div>
  );
}

/** The landscape home page: the campaign hero beside the Agent entry, the model hubs, then the model grid. */
export function HomeLanding({ showCampaignHero, active, onExpireCampaign, onMarkHeroCheckoutReturn, onMarkGridCheckoutReturn, onOpenModelHub, onOpenAgent, onOpenModel, onOpenGame }: {
  /** The Black Friday hero shows while the campaign runs and the visitor has not dismissed it. */
  showCampaignHero: boolean;
  active: boolean;
  onExpireCampaign: () => void;
  onMarkHeroCheckoutReturn?: (entryId: string) => void;
  onMarkGridCheckoutReturn?: (entryId: string) => void;
  onOpenModelHub: (id: string) => void;
  onOpenAgent: () => void;
  /** Opens the image or video editor with a model already picked. */
  onOpenModel: (target: StudioDestination) => void;
  /** Opens a playable game template's detail & live trial view. */
  onOpenGame?: (gameId: string) => void;
}) {
  const { t } = useI18n();
  const track = (extra: Record<string, string>) =>
    send('ui_click', { page_name: 'explore', area: 'explore_featured', element: 'open_studio', ...extra });

  return (
    <div className="om-home-landing">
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
      <section className="om-home-row-studios-section" aria-label={t('Models')}>
        <HorizontalRail label="Models" className="om-home-row-studios-rail" viewportClassName="om-home-row om-home-row-studios">
          {onOpenGame && (
            <GameTemplateCarouselCard
              active={active}
              onOpenGame={gameId => {
                track({ studio_id: 'game', nav_target: 'game-template', ...slugField('template_id', gameId) } as Record<string, string>);
                onOpenGame(gameId);
              }}
              onRemixGame={(game, localizedTitle) => {
                track({ studio_id: 'game', nav_target: 'super-agent', ...slugField('template_id', game.id) } as Record<string, string>);
                queueSuperAgentHandoff({
                  prompt: `${t('Remix')}：${localizedTitle}${game.description ? ` — ${game.description}` : ''}`,
                  mode: 'game',
                  newChat: true,
                  autoSend: false,
                });
                onOpenAgent();
              }}
            />
          )}
          {modelHubs.map(hub => (
            <ModelHubCard key={hub.id} hub={hub} active={active} onOpen={() => { track({ ...slugField('hub_id', hub.id), nav_target: 'model-hub' } as Record<string, string>); onOpenModelHub(hub.id); }} />
          ))}
        </HorizontalRail>
      </section>
      <HomeModelGrid active={active} showCampaign={showCampaignHero} onExpireCampaign={onExpireCampaign} onMarkCheckoutReturn={onMarkGridCheckoutReturn} onNavigate={onOpenModel} />
    </div>
  );
}
