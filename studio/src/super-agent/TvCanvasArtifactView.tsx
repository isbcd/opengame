import { toPublic } from '../../../shared/public-base';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { SuperAgentArtifact, SuperAgentResourceAttachment } from '../../../shared/super-agent';
import {
  bindTvHostSync,
  formatTvCanvasNodesContext,
  parseTvCanvasArtifactUrl,
  parseTvCanvasAttachMessage,
  parseTvStudioArtifactUrl,
  parseTvSuperAgentLaunchMessage,
  postTvCanvasFocusNodes,
  postTvRefreshInteractive,
  readTvHostTheme,
  readValidTvWorkspaceId,
  toTvLocale,
  tvStudioEmbedPath,
} from '../../../shared/tv-studio-host';
import { useI18n } from '../i18n/I18n';
import { useAccountSummary } from '../motion/AccountSettings';

export type PendingTvCanvasFocus = {
  projectId: string;
  canvasId: string;
  nodeIds: string[];
  nonce: number;
};

type TvCanvasArtifactViewProps = {
  url: string;
  title: string;
  reloadKey: number;
  workspaceId?: string | null;
  artifact?: SuperAgentArtifact;
  onAttachTvContext?: (attachment: SuperAgentResourceAttachment) => void;
  onFocusComposer?: (prompt?: string) => void;
  pendingFocus?: PendingTvCanvasFocus | null;
  onConsumePendingFocus?: (nonce: number) => void;
};

export function TvCanvasArtifactView({
  url,
  title,
  reloadKey,
  workspaceId,
  artifact,
  onAttachTvContext,
  onFocusComposer,
  pendingFocus,
  onConsumePendingFocus,
}: TvCanvasArtifactViewProps) {
  const { locale, t } = useI18n();
  const { account } = useAccountSummary();
  const effectiveWorkspaceId = readValidTvWorkspaceId(
    workspaceId ?? account?.activeWorkspace?.externalWorkspaceId ?? account?.activeWorkspace?.id ?? null,
  );
  const frameRef = useRef<HTMLIFrameElement>(null);
  const loadedRef = useRef(false);
  const liveCanvasRef = useRef<{ projectId: string; canvasId: string } | null>(null);
  const lastUrlRef = useRef(url);
  const parsedTarget = useMemo(() => parseTvCanvasArtifactUrl(url), [url]);
  const parsedStudioTarget = useMemo(() => parseTvStudioArtifactUrl(url), [url]);
  const isInteractiveTarget = parsedStudioTarget?.kind === 'interactive';
  const interactiveRevisionToken = useMemo(() => {
    if (!isInteractiveTarget) return '';
    const embedPath = tvStudioEmbedPath(url);
    const revFromUrl = embedPath && embedPath.includes('?')
      ? new URLSearchParams(embedPath.slice(embedPath.indexOf('?') + 1)).get('rev') ?? ''
      : '';
    return `${artifact?.revision ?? ''}|${revFromUrl}|${artifact?.updatedAt ?? ''}`;
  }, [isInteractiveTarget, url, artifact?.revision, artifact?.updatedAt]);
  const interactiveStableKey = useMemo(() => {
    if (!isInteractiveTarget || !parsedStudioTarget) return url;
    return [
      parsedStudioTarget.projectId,
      parsedStudioTarget.storyId ?? '',
      parsedStudioTarget.canvasId ?? '',
      parsedStudioTarget.mode ?? '',
    ].join(':');
  }, [isInteractiveTarget, parsedStudioTarget, url]);
  const lastInteractiveIdentityRef = useRef<string>(interactiveStableKey);
  const lastInteractiveRevisionRef = useRef<string>(interactiveRevisionToken);
  const latestInteractiveStateRef = useRef({ key: interactiveStableKey, rev: interactiveRevisionToken });
  latestInteractiveStateRef.current = { key: interactiveStableKey, rev: interactiveRevisionToken };
  const pendingInteractiveRefreshRef = useRef<{ projectId: string; storyId?: string; revision?: string } | null>(null);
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

  useEffect(() => {
    if (typeof window === 'undefined' || isInteractiveTarget) return;
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== frameRef.current?.contentWindow) return;
      const payload = event.data as { type?: unknown; projectId?: unknown; canvasId?: unknown } | null;
      if (
        !payload
        || payload.type !== 'opentv:active-canvas'
        || typeof payload.projectId !== 'string'
        || typeof payload.canvasId !== 'string'
      ) {
        return;
      }
      const nextProjectId = payload.projectId.trim();
      const nextCanvasId = payload.canvasId.trim();
      if (!nextProjectId || !nextCanvasId) return;
      if (parsedTarget && parsedTarget.projectId !== nextProjectId) return;
      liveCanvasRef.current = { projectId: nextProjectId, canvasId: nextCanvasId };
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [parsedTarget, isInteractiveTarget]);

  const iframeSrc = useMemo(() => {
    if (lastUrlRef.current !== interactiveStableKey) {
      lastUrlRef.current = interactiveStableKey;
      liveCanvasRef.current = null;
    }
    const embedPath = tvStudioEmbedPath(url);
    if (!embedPath) return null;
    const [rawPathname, rawSearch = ''] = embedPath.split('?');
    const liveCanvas = liveCanvasRef.current;
    const pathname = !isInteractiveTarget && parsedTarget && liveCanvas && liveCanvas.projectId === parsedTarget.projectId
      ? `/opentv-app/projects/${encodeURIComponent(parsedTarget.projectId)}/canvas/${encodeURIComponent(liveCanvas.canvasId)}`
      : rawPathname;
    const params = new URLSearchParams(rawSearch);
    if (isInteractiveTarget) {
      // Strip cache-busting rev param from iframe src so Turn 2+ story updates refresh in-place via postMessage.
      params.delete('rev');
    }
    params.set('cloud', '1');
    params.set('embed', 'studio');
    params.set('pane', '1');
    params.set('theme', readTvHostTheme());
    params.set('locale', toTvLocale(locale));
    if (effectiveWorkspaceId && !params.get('workspaceId')) {
      params.set('workspaceId', effectiveWorkspaceId);
    }
    return toPublic(`${pathname}?${params.toString()}`);
    // Keep initial theme/locale locked in src; runtime updates flow via postMessage.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initial mount URL only
  }, [interactiveStableKey, reloadKey]);

  useEffect(() => {
    loadedRef.current = false;
    lastInteractiveIdentityRef.current = latestInteractiveStateRef.current.key;
    lastInteractiveRevisionRef.current = latestInteractiveStateRef.current.rev;
    pendingInteractiveRefreshRef.current = null;
  }, [iframeSrc]);

  useEffect(() => {
    if (!isInteractiveTarget || !parsedStudioTarget || parsedStudioTarget.kind !== 'interactive') return;
    if (lastInteractiveIdentityRef.current !== interactiveStableKey) {
      lastInteractiveIdentityRef.current = interactiveStableKey;
      lastInteractiveRevisionRef.current = interactiveRevisionToken;
      pendingInteractiveRefreshRef.current = null;
      return;
    }
    if (!interactiveRevisionToken || lastInteractiveRevisionRef.current === interactiveRevisionToken) return;
    lastInteractiveRevisionRef.current = interactiveRevisionToken;
    const refreshPayload = {
      projectId: parsedStudioTarget.projectId,
      ...(parsedStudioTarget.storyId ? { storyId: parsedStudioTarget.storyId } : {}),
      ...(artifact?.revision ? { revision: artifact.revision } : {}),
    };
    if (!loadedRef.current) {
      pendingInteractiveRefreshRef.current = refreshPayload;
      return;
    }
    postTvRefreshInteractive(frameRef.current, refreshPayload);
  }, [isInteractiveTarget, parsedStudioTarget, interactiveStableKey, interactiveRevisionToken, artifact?.revision]);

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

  const flushPendingFocus = useCallback(() => {
    if (!pendingFocus || !loadedRef.current || !parsedTarget) return;
    if (
      pendingFocus.projectId !== parsedTarget.projectId
      || pendingFocus.canvasId !== parsedTarget.canvasId
    ) {
      return;
    }
    if (
      postTvCanvasFocusNodes(frameRef.current, {
        projectId: pendingFocus.projectId,
        canvasId: pendingFocus.canvasId,
        nodeIds: pendingFocus.nodeIds,
        force: true,
      })
    ) {
      onConsumePendingFocus?.(pendingFocus.nonce);
    }
  }, [onConsumePendingFocus, parsedTarget, pendingFocus]);

  useEffect(() => {
    flushPendingFocus();
  }, [flushPendingFocus]);

  if (!iframeSrc) return null;

  return (
    <div className="om-sa-iframe-stage" data-viewport="desktop">
      <div className="om-sa-iframe-frame">
        <iframe
          key={`${interactiveStableKey}:${reloadKey}`}
          ref={frameRef}
          src={iframeSrc}
          title={title || t('TV Studio')}
          allow="clipboard-read; clipboard-write"
          onLoad={() => {
            loadedRef.current = true;
            flushPendingFocus();
            const pendingRefresh = pendingInteractiveRefreshRef.current;
            if (pendingRefresh) {
              pendingInteractiveRefreshRef.current = null;
              postTvRefreshInteractive(frameRef.current, pendingRefresh);
            }
          }}
        />
      </div>
    </div>
  );
}
