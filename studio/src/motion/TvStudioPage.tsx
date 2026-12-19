import { useEffect, useMemo, useRef } from 'react';
import { useI18n } from '../i18n/I18n';
import './tvStudio.css';

type TvStudioPageProps = {
  active: boolean;
  subPath?: string | null;
  onSubPathChange?: (nextPath: string | null) => void;
};

const TV_LOCALE_MAP: Record<string, 'zh-CN' | 'en'> = {
  'zh-CN': 'zh-CN',
};

function toTvLocale(locale: string): 'zh-CN' | 'en' {
  return TV_LOCALE_MAP[locale] ?? 'en';
}

function readHostTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'dark';
  const attr = document.documentElement.getAttribute('data-theme');
  return attr === 'light' || attr === 'paper' ? 'light' : 'dark';
}

function normalizeTvSubPath(raw?: string | null): string {
  if (!raw || raw === '/') return '/';
  const cleaned = raw.startsWith('/') ? raw : `/${raw}`;
  return cleaned.startsWith('//') ? '/' : cleaned;
}

export function TvStudioPage({ active, subPath, onSubPathChange }: TvStudioPageProps) {
  const { locale, t } = useI18n();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const onSubPathChangeRef = useRef(onSubPathChange);
  onSubPathChangeRef.current = onSubPathChange;
  const lastReportedPathRef = useRef<string>(normalizeTvSubPath(subPath));

  // Lock initial src so internal iframe navigation never reloads the OpenTV React tree.
  const initialSrc = useMemo(() => {
    const startPath = normalizeTvSubPath(subPath);
    const params = new URLSearchParams({
      cloud: '1',
      embed: 'studio',
      theme: readHostTheme(),
      locale: toTvLocale(locale),
    });
    return `/opentv-app${startPath === '/' ? '/' : startPath}?${params.toString()}`;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initial mount URL only
  }, []);

  // Push host locale & theme changes into the embedded OpenTV app.
  useEffect(() => {
    const pushSync = () => {
      const target = frameRef.current?.contentWindow;
      if (!target || typeof window === 'undefined') return;
      target.postMessage(
        {
          type: 'opentv:host-sync',
          theme: readHostTheme(),
          locale: toTvLocale(locale),
        },
        window.location.origin,
      );
    };
    pushSync();
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(pushSync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, [locale]);

  // Receive route updates from the embedded OpenTV app and reflect them under /studios/tv/*.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== frameRef.current?.contentWindow) return;
      const payload = event.data as { type?: unknown; path?: unknown } | null;
      if (!payload || payload.type !== 'opentv:route' || typeof payload.path !== 'string') return;
      const next = normalizeTvSubPath(payload.path);
      if (next === lastReportedPathRef.current) return;
      lastReportedPathRef.current = next;
      if (activeRef.current) {
        onSubPathChangeRef.current?.(next === '/' ? null : next);
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, []);

  return (
    <iframe
      ref={frameRef}
      src={initialSrc}
      title={t('TV Studio')}
      className="om-tv-studio-frame"
      allow="clipboard-read; clipboard-write"
    />
  );
}
