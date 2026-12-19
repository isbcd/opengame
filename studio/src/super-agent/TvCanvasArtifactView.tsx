import { useMemo, useRef } from 'react';
import { useI18n } from '../i18n/I18n';
import { readTvHostTheme, toTvLocale, tvCanvasEmbedPath, useTvHostSync } from '../motion/tvStudioHost';
import '../motion/tvStudio.css';

type TvCanvasArtifactViewProps = {
  url: string;
  title: string;
  reloadKey: number;
};

export function TvCanvasArtifactView({ url, title, reloadKey }: TvCanvasArtifactViewProps) {
  const { locale, t } = useI18n();
  const frameRef = useRef<HTMLIFrameElement>(null);

  const iframeSrc = useMemo(() => {
    const embedPath = tvCanvasEmbedPath(url);
    if (!embedPath) return null;
    const [pathname, rawSearch = ''] = embedPath.split('?');
    const params = new URLSearchParams(rawSearch);
    params.set('cloud', '1');
    params.set('embed', 'studio');
    params.set('theme', readTvHostTheme());
    params.set('locale', toTvLocale(locale));
    return `${pathname}?${params.toString()}`;
    // Keep initial theme/locale locked in src; runtime updates flow via postMessage.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initial mount URL only
  }, [url, reloadKey]);

  useTvHostSync(frameRef, locale);

  if (!iframeSrc) return null;

  return (
    <div className="om-tv-studio-host">
      <iframe
        key={`${url}:${reloadKey}`}
        ref={frameRef}
        src={iframeSrc}
        title={title || t('TV Studio')}
        className="om-tv-studio-frame"
        allow="clipboard-read; clipboard-write"
      />
    </div>
  );
}
