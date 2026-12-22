import { useEffect, useMemo, useRef } from 'react';
import type { SuperAgentArtifact, SuperAgentResourceAttachment } from '../../../shared/super-agent';
import {
  bindTvHostSync,
  formatTvCanvasNodesContext,
  parseTvCanvasAttachMessage,
  parseTvSuperAgentLaunchMessage,
  readTvHostTheme,
  readValidTvWorkspaceId,
  toTvLocale,
  tvCanvasEmbedPath,
} from '../../../shared/tv-studio-host';
import { useI18n } from '../i18n/I18n';
import { useAccountSummary } from '../motion/AccountSettings';

type TvCanvasArtifactViewProps = {
  url: string;
  title: string;
  reloadKey: number;
  workspaceId?: string | null;
  artifact?: SuperAgentArtifact;
  onAttachTvContext?: (attachment: SuperAgentResourceAttachment) => void;
  onFocusComposer?: (prompt?: string) => void;
};

export function TvCanvasArtifactView({
  url,
  title,
  reloadKey,
  workspaceId,
  artifact,
  onAttachTvContext,
  onFocusComposer,
}: TvCanvasArtifactViewProps) {
  const { locale, t } = useI18n();
  const { account } = useAccountSummary();
  const effectiveWorkspaceId = readValidTvWorkspaceId(
    workspaceId ?? account?.activeWorkspace?.externalWorkspaceId ?? account?.activeWorkspace?.id ?? null,
  );
  const frameRef = useRef<HTMLIFrameElement>(null);
  const tRef = useRef(t);
  tRef.current = t;
  const urlRef = useRef(url);
  urlRef.current = url;
  const titleRef = useRef(title);
  titleRef.current = title;
  const artifactRef = useRef(artifact);
  artifactRef.current = artifact;
  const onAttachTvContextRef = useRef(onAttachTvContext);
  onAttachTvContextRef.current = onAttachTvContext;
  const onFocusComposerRef = useRef(onFocusComposer);
  onFocusComposerRef.current = onFocusComposer;

  const iframeSrc = useMemo(() => {
    const embedPath = tvCanvasEmbedPath(url);
    if (!embedPath) return null;
    const [pathname, rawSearch = ''] = embedPath.split('?');
    const params = new URLSearchParams(rawSearch);
    params.set('cloud', '1');
    params.set('embed', 'studio');
    params.set('pane', 'artifact');
    params.set('theme', readTvHostTheme());
    params.set('locale', toTvLocale(locale));
    if (effectiveWorkspaceId && !params.get('workspaceId')) {
      params.set('workspaceId', effectiveWorkspaceId);
    }
    return `${pathname}?${params.toString()}`;
    // Keep initial theme/locale locked in src; runtime updates flow via postMessage.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initial mount URL only
  }, [url, reloadKey]);

  useEffect(
    () => bindTvHostSync(() => frameRef.current, locale, effectiveWorkspaceId),
    [locale, effectiveWorkspaceId],
  );

  // Handle auth renewal, node-to-composer attachment, and AI Chat focus requests from the embedded canvas.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const replyAck = (handoffId: string | undefined, ok: boolean, error?: string) => {
      if (!handoffId) return;
      frameRef.current?.contentWindow?.postMessage(
        {
          type: 'opentv:super-agent-ack',
          handoffId,
          ok,
          ...(error ? { error } : {}),
        },
        window.location.origin,
      );
    };

    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== frameRef.current?.contentWindow) return;
      const payload = event.data as { type?: unknown } | null;
      if (!payload || typeof payload !== 'object') return;

      if (payload.type === 'opentv:auth-required') {
        const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        window.location.assign(`/auth/login?${new URLSearchParams({ returnTo }).toString()}`);
        return;
      }

      const attachMsg = parseTvCanvasAttachMessage(payload);
      if (attachMsg) {
        const summary = formatTvCanvasNodesContext(attachMsg.nodes, {
          multiTitle: tRef.current('{count} Canvas Nodes', { count: attachMsg.nodes.length }),
          header: tRef.current('Selected TV Canvas nodes:'),
        });
        const currentArtifact = artifactRef.current;
        const attachment: SuperAgentResourceAttachment = {
          id: `tv-nodes:${attachMsg.projectId ?? 'canvas'}:${attachMsg.nodes.map(n => n.id).join(',')}`,
          kind: 'browser-annotation',
          title: summary.title,
          subtitle: summary.subtitle,
          ...(currentArtifact?.id ? { artifactId: currentArtifact.id } : {}),
          annotation: {
            mode: 'select',
            pageUrl: urlRef.current,
            pageTitle: titleRef.current || undefined,
            comment: summary.comment,
            ...(currentArtifact?.id ? { artifactId: currentArtifact.id } : {}),
            ...(currentArtifact?.kind ? { artifactKind: currentArtifact.kind } : {}),
            ...(attachMsg.projectId ? { projectId: attachMsg.projectId } : {}),
          },
        };
        onAttachTvContextRef.current?.(attachment);
        onFocusComposerRef.current?.();
        replyAck(attachMsg.handoffId, true);
        return;
      }

      const launchMsg = parseTvSuperAgentLaunchMessage(payload);
      if (launchMsg) {
        onFocusComposerRef.current?.(launchMsg.prompt || undefined);
        replyAck(launchMsg.handoffId, true);
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, []);

  if (!iframeSrc) return null;

  return (
    <div className="om-sa-iframe-stage" data-viewport="desktop">
      <div className="om-sa-iframe-frame">
        <iframe
          key={`${url}:${reloadKey}`}
          ref={frameRef}
          src={iframeSrc}
          title={title || t('TV Studio')}
          allow="clipboard-read; clipboard-write"
        />
      </div>
    </div>
  );
}
