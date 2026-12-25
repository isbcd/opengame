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

const WORKFLOW_EN_COPY: Record<string, { title: string; description: string; category: string; tags: string[] }> = {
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

const WORKFLOW_CATEGORY_ZH: Record<string, string> = {
  'short-drama': '短剧',
  'comic-drama': '漫剧',
  lipsync: '数字人',
  commercial: '工作流',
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

function isZhLocale(locale: string): boolean {
  return locale.trim().toLowerCase().startsWith('zh');
}

export function TvStudioGuestGallery({ returnTo }: { returnTo: string }) {
  const { locale, t } = useI18n();
  const zh = isZhLocale(locale);
  const [filter, setFilter] = useState<GuestFilter>('all');

  const cards = useMemo<GuestTemplateCard[]>(() => {
    const workflowCards: GuestTemplateCard[] = BUILTIN_WORKFLOW_TEMPLATES.map((tpl) => {
      const en = WORKFLOW_EN_COPY[tpl.id];
      const cover = WORKFLOW_COVER_BY_ID[tpl.id] ?? '/api/opentv/covers/neon-rain.jpg';
      const nodeCount = tpl.nodes?.length ?? 0;
      const ratio = tpl.aspectRatio ?? '9:16';
      return {
        id: tpl.id,
        kind: 'workflow',
        title: zh ? tpl.name : (en?.title ?? tpl.name),
        description: zh ? tpl.description : (en?.description ?? tpl.description),
        categoryLabel: zh ? (WORKFLOW_CATEGORY_ZH[tpl.category] ?? '短剧工作流') : (en?.category ?? 'Workflow'),
        aspectRatio: ratio,
        metaLabel: zh ? `${nodeCount} 节点` : `${nodeCount} nodes`,
        tags: (zh ? tpl.tags : (en?.tags ?? tpl.tags)).slice(0, 3),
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
        categoryLabel: tpl.category || (zh ? '互动短剧' : 'Interactive'),
        aspectRatio: tpl.aspectRatio || '16:9',
        metaLabel: zh ? `${scenes} 幕 · ${endings} 结局` : `${scenes} scenes · ${endings} endings`,
        tags: (tpl.tags ?? []).slice(0, 3),
        coverUrl: toPublic(cover),
        returnPath: tvHostPath('/interactive'),
      };
    });

    return [...workflowCards, ...interactiveCards];
  }, [locale, zh]);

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
          <div className="om-choice-tabs" role="tablist" aria-label={zh ? '模板分类' : 'Template categories'}>
            {(
              [
                ['all', zh ? `全部模板 (${cards.length})` : `All templates (${cards.length})`],
                ['workflow', zh ? '短剧工作流' : 'Short Drama Workflows'],
                ['interactive', zh ? '互动短剧' : 'Interactive Episodes'],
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
            {zh ? '浏览官方短剧与互动剧模板，点击使用后登录即可开画布创作' : 'Browse official drama & interactive templates — sign in when ready to remix'}
          </span>
        </div>

        <section className="om-tv-guest-grid" aria-label={zh ? '官方模板与灵感' : 'Official templates & inspiration'}>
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
                    {card.tags.map((tag) => (
                      <span key={tag} className="om-badge">{tag}</span>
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
                    {zh ? '使用模板' : 'Use template'}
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
