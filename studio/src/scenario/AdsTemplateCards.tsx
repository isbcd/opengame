import type { ReactNode } from 'react';
import { useI18n } from '../i18n/I18n';
import type { CinemaTemplate } from '../motion/cinemaTemplates';
import { formatKitStyleTitle } from './adsKitStyleCatalog';
import type { TemplateFormatSpec } from './adsTemplateLayout';
import type { CuratedAdTemplate } from './curatedAdTemplates';
import { MARKETPLACE_TEMPLATE_IDS } from './marketplaceImageTemplates';

const OVERLAY_ACRONYMS = new Set(['UGC', '3C', 'DTC', 'ASMR', 'POV', 'OOTD', 'AI', 'CTR', 'VIP']);

function formatOverlayTypeEn(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'Template';
  return trimmed
    .split(/\s+/)
    .map((word, idx) => {
      const upper = word.toUpperCase();
      if (OVERLAY_ACRONYMS.has(upper)) return upper;
      const lower = word.toLowerCase();
      return idx === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
    })
    .join(' ');
}

function TemplateMediaCardFrame({
  format,
  typeLabel,
  title,
  onSelect,
  dataAttrs,
  children,
}: {
  format: TemplateFormatSpec;
  typeLabel: string;
  title: string;
  onSelect: () => void;
  dataAttrs: Record<string, string | true | undefined>;
  children: ReactNode;
}) {
  return (
    <article
      className="om-ads-tpl-card"
      {...dataAttrs}
      data-minimal-card="true"
      data-format={format.id}
      data-wide={format.isWide || undefined}
      role="button"
      tabIndex={0}
      aria-label={`${typeLabel} · ${title}`}
      onClick={onSelect}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect();
        }
      }}
    >
      <div
        className="om-ads-tpl-thumb"
        style={{ aspectRatio: format.cssAspect }}
      >
        {children}
        <div className="om-ads-tpl-media-overlay" aria-hidden="true">
          <span className="om-ads-tpl-media-type">{typeLabel}</span>
          <strong className="om-ads-tpl-media-title">{title}</strong>
        </div>
      </div>
    </article>
  );
}

export function CollectionCuratedCard({
  item,
  format,
  eager = false,
  onSelect,
}: {
  item: CuratedAdTemplate;
  format: TemplateFormatSpec;
  eager?: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const isVideoTemplate = Boolean(item.previewVideo);
  const useDirectTitle = isVideoTemplate || MARKETPLACE_TEMPLATE_IDS.has(item.id);
  const title = useDirectTitle ? t(item.titleEn) : formatKitStyleTitle(item, t);
  const translatedBadge = t(item.badgeEn);
  const typeLabel = isVideoTemplate
    ? (item.ugcTrack === 'tiktok' ? t('TikTok video') : t('UGC video'))
    : (translatedBadge !== item.badgeEn ? translatedBadge : formatOverlayTypeEn(item.badgeEn));

  return (
    <TemplateMediaCardFrame
      format={format}
      typeLabel={typeLabel}
      title={title}
      onSelect={onSelect}
      dataAttrs={{
        'data-curated-template': item.id,
        'data-ugc-track': item.ugcTrack,
        'data-has-video': isVideoTemplate ? 'true' : undefined,
      }}
    >
      {item.previewVideo ? (
        <video
          src={item.previewVideo}
          poster={item.poster}
          autoPlay
          muted
          loop
          playsInline
          preload={eager ? 'auto' : 'metadata'}
          aria-hidden="true"
        />
      ) : (
        <img
          src={item.poster}
          alt=""
          loading={eager ? 'eager' : 'lazy'}
          decoding="async"
          draggable={false}
        />
      )}
    </TemplateMediaCardFrame>
  );
}

export function CollectionCinemaCard({
  cinema,
  format,
  eager = false,
  onSelect,
}: {
  cinema: CinemaTemplate;
  format: TemplateFormatSpec;
  eager?: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const title = t(cinema.en.title);
  const typeLabel = t('Brand film');

  return (
    <TemplateMediaCardFrame
      format={format}
      typeLabel={typeLabel}
      title={title}
      onSelect={onSelect}
      dataAttrs={{ 'data-cinema-template': cinema.id }}
    >
      <img
        src={cinema.poster}
        alt=""
        loading={eager ? 'eager' : 'lazy'}
        decoding="async"
        draggable={false}
      />
    </TemplateMediaCardFrame>
  );
}
