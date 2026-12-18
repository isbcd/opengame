import { Tooltip } from '@base-ui/react/tooltip';
import { Button } from 'open-design-ui/button';
import { useId, useState, type ReactNode } from 'react';
import { POPUP_LAYER } from '../components/ui/floatingSurface';
import { Popover } from '../components/ui/Popover';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import { AssetHoverVideo } from '../motion/AssetHoverVideo';
import type { StudioPromptStarter } from './studioPromptStarters';

export function PromptStarterCard({
  coverUrl, title, preview, film, children, ...props
}: {
  coverUrl: string;
  film?: { label: string; covers: string[]; onViewAll: () => void };
  title: string;
  preview?: StudioPromptStarter['preview'];
  'data-active'?: 'true';
  onClick: () => void;
  children: ReactNode;
}) {
  const previewId = useId();
  const [open, setOpen] = useState(false);
  const card = (
    <Button type="button" variant="plain" className="om-sa-prompt-starter-card" title={preview ? undefined : title} {...props}>
      {film ? (
        <span className="om-sa-starter-film" aria-hidden="true">
          {film.covers.map(src => <img key={src} src={src} alt="" decoding="async" />)}
        </span>
      ) : (
        <img className="om-sa-prompt-starter-thumb" src={coverUrl} alt="" width={28} height={28} decoding="async" />
      )}
      {children}
    </Button>
  );
  if (!preview) return card;
  if (film) {
    const portrait = preview.aspect === 'portrait';
    const viewAll = <FilmPreviewActions kind="all" onClick={() => { setOpen(false); film.onViewAll(); }} />;
    return (
      <Popover trigger={card} openOnHover arrow side="top" aria-label={film.label}
        className={portrait ? 'om-sa-film-preview om-sa-film-portrait' : 'om-sa-film-preview'} initialFocus={false} finalFocus={false}
        open={open} onOpenChange={(next, details) => setOpen(next && details.reason !== 'trigger-press')}>
        <div className="om-sa-film-preview-media">
          <PromptPreviewMedia preview={{ ...preview, poster: coverUrl }} coverUrl={coverUrl} />
          {!portrait && viewAll}
        </div>
        <div className="om-sa-film-preview-copy">
          <strong>{film.label}</strong>
          <p>{title}</p>
          {portrait && viewAll}
          <FilmPreviewActions kind="use" onClick={() => { setOpen(false); props.onClick(); }} />
        </div>
      </Popover>
    );
  }
  return (
    <Tooltip.Root disableHoverablePopup open={open} onOpenChange={setOpen}>
      <Tooltip.Trigger render={card} delay={160} aria-describedby={open ? previewId : undefined} />
      <Tooltip.Portal>
        <Tooltip.Positioner side="bottom" sideOffset={6} collisionPadding={8} className={`${POPUP_LAYER} pointer-events-none`}>
          <Tooltip.Popup id={previewId} role="tooltip" className="om-sa-prompt-preview" data-aspect={preview.aspect} aria-label={title}>
            <PromptPreviewMedia preview={preview} coverUrl={coverUrl} />
            <div aria-hidden="true">{children}</div>
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

function FilmPreviewActions({ kind, onClick }: { kind: 'all' | 'use'; onClick: () => void }) {
  const { t } = useI18n();
  return <Button type="button" variant={kind === 'use' ? 'primary' : 'plain'} onClick={onClick}>
    {kind === 'use' ? <>{t('Use prompt')}<RemixIcon name="arrow-right-s-line" size={16} /></> : t('View all')}
  </Button>;
}

function PromptPreviewMedia({ preview, coverUrl }: {
  preview: NonNullable<StudioPromptStarter['preview']>;
  coverUrl: string;
}) {
  const { poster, video } = preview;
  const still = <img src={poster ?? coverUrl} alt="" />;
  if (!video || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return still;
  return (
    <>
      {poster && still}
      <AssetHoverVideo src={video} fallback={poster ? undefined : still} />
    </>
  );
}
