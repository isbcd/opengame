import { useMemo, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { RiArrowRightUpLine, RiFilmLine, RiGitBranchLine, RiLoginBoxLine, RiSparklingLine } from 'open-design-ui/icons';
import { BUILTIN_WORKFLOW_TEMPLATES } from '../../../packages/opentv-shared/builtin-workflow-templates';
import { getLocalizedInteractiveTemplates } from '../../../packages/opentv-shared/interactive-templates';
import { toPublic } from '../../../shared/public-base';
import { tvHostPath } from '../../../shared/tv-route';
import { useI18n } from '../i18n/I18n';
import { buildLoginUrl, navigateToHostedLogin } from './accountLogin';

type GuestFilter = 'all' | 'workflow' | 'interactive';

type GuestTemplateCard = {
  id: string;
  kind: 'workflow' | 'interactive';
  title: string;
  description: string;
  categoryLabel: string;
  aspectRatio: string;
  metaLabel: string;
  tags: string[];
  coverUrl: string;
  returnPath: string;
};

const WORKFLOW_COVER_BY_ID: Record<string, string> = {
  'tpl-short-drama-9x16': '/api/opentv/covers/neon-rain.jpg',
  'tpl-comic-changan-16x9': '/api/opentv/covers/cyber-changan.jpg',
  'tpl-digital-human-lipsync': '/api/opentv/covers/digital-lipsync.jpg',
  'tpl-ab-compare-h3-happywan': '/api/opentv/covers/ab-compare.jpg',
};

const WORKFLOW_COPY_KEYS: Record<string, { title: string; description: string; category: string; tags: readonly string[] }> = {
  'tpl-short-drama-9x16': {
    title: 'Neon Rain · 9:16 Urban Suspense Short Drama',
    description: 'End-to-end 9:16 short drama pipeline with character sheet, multi-shot keyframes, video motion, dialogue TTS, and final stitch.',
    category: 'Short Drama',
    tags: ['Short Drama', 'Suspense', 'AI Director'],
  },
  'tpl-comic-changan-16x9': {
    title: "Cyber Chang'an · 16:9 Motion Comic",
    description: '16:9 stylized guofeng cyber motion comic workflow from character lock and cel-shaded panels to animated shots and voiceover.',
    category: 'Motion Comic',
    tags: ['Motion Comic', 'Cyber Guofeng', 'Storyboard'],
  },
  'tpl-digital-human-lipsync': {
    title: 'Digital Human Lip-Sync & Dialogue',
    description: 'Create consistent presenter visuals paired with expressive speech synthesis and lip-synced talking-head video shots.',
    category: 'Lip-Sync',
    tags: ['Digital Human', 'Lip-Sync', 'Voiceover'],
  },
  'tpl-ab-compare-h3-happywan': {
    title: 'Seedance 2.0 vs HappyWan A/B Compare',
    description: 'Run two flagship video models side by side from the same keyframe and prompt to compare motion fidelity and pacing.',
    category: 'Workflow',
    tags: ['A/B Compare', 'Seedance 2.0', 'HappyWan'],
  },
};

const INTERACTIVE_STILL_BY_ID: Record<string, string> = {
  'midnight-station': '/api/opentv/stills/ig-midnight-station.webp',
  'palace-reborn-vertical': '/api/opentv/stills/ig-palace-reborn.webp',
  'neon-rain-drama': '/api/opentv/stills/ig-neon-rain.webp',
  'fork-road': '/api/opentv/stills/ig-game-fantasy-fork.webp',
  'quiz-gauntlet': '/api/opentv/stills/ig-game-anime-mystery.webp',
  'personality-test': '/api/opentv/stills/ig-rooftop-sunset.webp',
  'unboxing-showcase': '/api/opentv/stills/ig-game-cyber-boss.webp',
};

export function TvStudioGuestGallery({ returnTo }: { returnTo: string }) {
  const { locale, t } = useI18n();
  const [filter, setFilter] = useState<GuestFilter>('all');

  const cards = useMemo<GuestTemplateCard[]>(() => {
    const workflowCards: GuestTemplateCard[] = BUILTIN_WORKFLOW_TEMPLATES.map((tpl) => {
      const copy = WORKFLOW_COPY_KEYS[tpl.id];
      const cover = WORKFLOW_COVER_BY_ID[tpl.id] ?? '/api/opentv/covers/neon-rain.jpg';
      const nodeCount = tpl.nodes?.length ?? 0;
      const ratio = tpl.aspectRatio ?? '9:16';
      return {
        id: tpl.id,
        kind: 'workflow',
        title: copy ? t(copy.title) : tpl.name,
        description: copy ? t(copy.description) : tpl.description,
        categoryLabel: t(copy?.category ?? 'Short Drama Workflows', undefined, 'tv studio'),
        aspectRatio: ratio,
        metaLabel: t('{count} nodes', { count: nodeCount }),
        tags: (copy ? copy.tags.map((tag) => t(tag, undefined, 'tv studio')) : tpl.tags).slice(0, 3),
        coverUrl: toPublic(cover),
        returnPath: tvHostPath(`/featured?template=${encodeURIComponent(tpl.id)}`),
      };
    });

    const interactiveCards: GuestTemplateCard[] = getLocalizedInteractiveTemplates(locale).map((tpl) => {
      const cover = INTERACTIVE_STILL_BY_ID[tpl.id] ?? '/api/opentv/stills/ig-midnight-station.webp';
      const scenes = tpl.nodeCount ?? 0;
      const endings = tpl.endingCount ?? 0;
      return {
        id: tpl.id,
        kind: 'interactive',
        title: tpl.title,
        description: tpl.description,
        categoryLabel: tpl.category || t('Interactive Episodes'),
        aspectRatio: tpl.aspectRatio || '16:9',
        metaLabel: t('{scenes} scenes · {endings} endings', { scenes, endings }),
        tags: (tpl.tags ?? []).slice(0, 3),
        coverUrl: toPublic(cover),
        returnPath: tvHostPath('/interactive'),
      };
    });

    return [...workflowCards, ...interactiveCards];
  }, [locale, t]);

  const visibleCards = useMemo(
    () => (filter === 'all' ? cards : cards.filter((card) => card.kind === filter)),
    [cards, filter],
  );

  const signInWithReturn = (targetReturnTo: string, hookId: 'studio_entry' | 'template_use') => {
    void navigateToHostedLogin(
      buildLoginUrl(targetReturnTo, { hookId }),
      { returnTo: targetReturnTo, hookId, entryType: 'tv' },
    );
  };

  return (
    <main className="om-tv-studio-guest" aria-label={t('Short Drama Studio')}>
      <div className="om-tv-guest-shell">
        <header className="om-tv-guest-hero">
          <div className="om-tv-guest-hero-copy">
            <div className="om-tv-studio-guest-icon" aria-hidden="true">
              <RiFilmLine size={24} />
            </div>
            <div className="om-tv-guest-hero-text">
              <h1 className="om-title">{t('Short Drama Studio')}</h1>
              <p className="om-muted">
                {t('Create AI short dramas, storyboards, and interactive episodes in one workspace once you sign in.')}
              </p>
            </div>
          </div>
          <div className="om-tv-guest-hero-actions">
            <Button
              variant="plain"
              type="button"
              className="om-button h-auto"
              data-primary
              onClick={() => signInWithReturn(returnTo, 'studio_entry')}
            >
              <RiLoginBoxLine size={16} />
              {t('Sign in with OpenDesign')}
            </Button>
          </div>
        </header>

        <div className="om-tv-guest-toolbar">
          <div className="om-choice-tabs" role="tablist" aria-label={t('Template categories')}>
            {(
              [
                ['all', t('All templates ({count})', { count: cards.length })],
                ['workflow', t('Short Drama Workflows')],
                ['interactive', t('Interactive Episodes')],
              ] as const
            ).map(([key, label]) => (
              <Button
                key={key}
                variant="plain"
                type="button"
                role="tab"
                className="om-nav-item"
                aria-selected={filter === key}
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {label}
              </Button>
            ))}
          </div>
          <span className="om-muted om-tv-guest-hint">
            <RiSparklingLine size={14} aria-hidden="true" />
            {t('Browse official drama & interactive templates — sign in when ready to remix')}
          </span>
        </div>

        <section className="om-tv-guest-grid" aria-label={t('Official templates & inspiration')}>
          {visibleCards.map((card) => (
            <article key={`${card.kind}:${card.id}`} className="om-tv-guest-card" data-tv-guest-template={card.id}>
              <div className="om-tv-guest-cover">
                <img
                  src={card.coverUrl}
                  alt={card.title}
                  loading="lazy"
                  decoding="async"
                />
                <div className="om-tv-guest-cover-badges">
                  <span className="om-badge">
                    {card.kind === 'interactive' && <RiGitBranchLine size={12} aria-hidden="true" />}
                    {card.categoryLabel}
                  </span>
                  <span className="om-badge">{card.aspectRatio}</span>
                </div>
              </div>
              <div className="om-tv-guest-body">
                <div className="om-tv-guest-title-row">
                  <h2 className="om-subtitle">{card.title}</h2>
                  <span className="om-muted om-tv-guest-meta">{card.metaLabel}</span>
                </div>
                <p className="om-muted om-tv-guest-desc">{card.description}</p>
                <div className="om-tv-guest-footer">
                  <div className="om-tv-guest-tags">
                    {card.tags.map((tag, index) => (
                      <span key={`${card.id}-tag-${index}`} className="om-badge">{tag}</span>
                    ))}
                  </div>
                  <Button
                    variant="plain"
                    size="sm"
                    type="button"
                    className="om-button h-auto"
                    data-primary
                    onClick={() => signInWithReturn(card.returnPath, 'template_use')}
                  >
                    {t('Use template')}
                    <RiArrowRightUpLine size={14} />
                  </Button>
                </div>
              </div>
            </article>
          ))}
        </section>
      </div>
    </main>
  );
}
