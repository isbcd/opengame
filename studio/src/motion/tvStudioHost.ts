import { useEffect, type RefObject } from 'react';
import type { SuperAgentArtifact } from '../../../shared/super-agent';

const TV_CANVAS_PATH_RE = /^\/opentv-app\/projects\/([^/?#]+)\/canvas\/([^/?#]+)/;
const TV_LOCALE_MAP: Record<string, 'zh-CN' | 'en'> = {
  'zh-CN': 'zh-CN',
};

export function toTvLocale(locale: string): 'zh-CN' | 'en' {
  return TV_LOCALE_MAP[locale] ?? 'en';
}

export function readTvHostTheme(): 'light' | 'dark' {
  if (typeof document === 'undefined') return 'dark';
  const attr = document.documentElement.getAttribute('data-theme');
  return attr === 'light' || attr === 'paper' ? 'light' : 'dark';
}

export function useTvHostSync(frameRef: RefObject<HTMLIFrameElement | null>, locale: string): void {
  useEffect(() => {
    const pushSync = () => {
      const target = frameRef.current?.contentWindow;
      if (!target || typeof window === 'undefined') return;
      target.postMessage(
        {
          type: 'opentv:host-sync',
          theme: readTvHostTheme(),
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
  }, [frameRef, locale]);
}

export function buildTvCanvasArtifactUrl(projectId: string, canvasId: string): string {
  const path = `/opentv-app/projects/${encodeURIComponent(projectId)}/canvas/${encodeURIComponent(canvasId)}?cloud=1&embed=studio`;
  if (typeof window !== 'undefined' && /^https?:$/.test(window.location.protocol)) {
    return `${window.location.origin}${path}`;
  }
  return path;
}

export function tvCanvasEmbedPath(url?: string | null): string | null {
  if (!url) return null;
  if (TV_CANVAS_PATH_RE.test(url)) return url;
  try {
    const parsed = new URL(url);
    if (TV_CANVAS_PATH_RE.test(parsed.pathname)) {
      return `${parsed.pathname}${parsed.search}`;
    }
  } catch {
    // fail-open: non-URL strings simply do not match a TV canvas path
  }
  return null;
}

export function isTvCanvasArtifact(
  artifact?: Pick<SuperAgentArtifact, 'kind' | 'url'> | null,
): boolean {
  return Boolean(artifact?.kind === 'web' && tvCanvasEmbedPath(artifact.url));
}

export function isRemoteWebArtifact(
  artifact?: Pick<SuperAgentArtifact, 'kind' | 'url'> | null,
): boolean {
  return Boolean(artifact?.kind === 'web' && !isTvCanvasArtifact(artifact));
}
