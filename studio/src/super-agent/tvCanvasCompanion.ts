import type { SuperAgentArtifact } from '../../../shared/super-agent';
import {
  buildTvCanvasArtifactUrl,
  isTvCanvasArtifact,
  parseTvCanvasArtifactUrl,
  type TvInteractiveMode,
} from '../../../shared/tv-studio-host';

type RequestedTvTarget = {
  kind?: 'canvas' | 'interactive';
  projectId: string;
  canvasId?: string;
  storyId?: string;
  mode?: TvInteractiveMode;
  workspaceId?: string;
};

type TvCanvasSyncTarget = {
  projectId: string;
  canvasId: string;
  workspaceId?: string;
};

export function tvTargetKey(target: RequestedTvTarget): string {
  const projectId = target.projectId.trim();
  const canvasId = target.canvasId?.trim() ?? '';
  if (target.kind === 'interactive') {
    const storyId = target.storyId?.trim() ?? '';
    return `interactive:${projectId}:${storyId}:${canvasId}:${target.mode ?? ''}`;
  }
  return `${projectId}:${canvasId}`;
}

function readTvArtifactWorkspaceId(url?: string | null): string | undefined {
  if (!url) return undefined;
  const queryStart = url.indexOf('?');
  if (queryStart < 0) return undefined;
  const value = new URLSearchParams(url.slice(queryStart + 1)).get('workspaceId')?.trim();
  return value || undefined;
}

export function tvCanvasSyncKey(chatId: string, projectId: string, workspaceId?: string): string {
  return `${chatId}:${projectId}:${workspaceId ?? ''}`;
}

export function applyResolvedTvCanvasUrls(
  artifacts: SuperAgentArtifact[],
  resolvedCanvasByProject: Record<string, string>,
): SuperAgentArtifact[] {
  if (Object.keys(resolvedCanvasByProject).length === 0 || artifacts.length === 0) return artifacts;
  const tvCountByProject = new Map<string, number>();
  for (const item of artifacts) {
    if (!isTvCanvasArtifact(item)) continue;
    const parsed = parseTvCanvasArtifactUrl(item.url);
    if (!parsed) continue;
    tvCountByProject.set(parsed.projectId, (tvCountByProject.get(parsed.projectId) ?? 0) + 1);
  }
  let changed = false;
  const next = artifacts.map(item => {
    if (!isTvCanvasArtifact(item)) return item;
    const parsed = parseTvCanvasArtifactUrl(item.url);
    if (!parsed || tvCountByProject.get(parsed.projectId) !== 1) return item;
    const latestCanvasId = resolvedCanvasByProject[parsed.projectId];
    if (!latestCanvasId || latestCanvasId === parsed.canvasId) return item;
    changed = true;
    return {
      ...item,
      url: buildTvCanvasArtifactUrl(parsed.projectId, latestCanvasId, readTvArtifactWorkspaceId(item.url)),
    };
  });
  return changed ? next : artifacts;
}

export function serializeSingleTvCanvasTargetsKey(
  artifacts: SuperAgentArtifact[],
  fallbackWorkspaceId?: string,
): string {
  const tvTargets = new Map<string, { canvasId: string; workspaceId?: string; count: number }>();
  for (const item of artifacts) {
    if (!isTvCanvasArtifact(item)) continue;
    const parsed = parseTvCanvasArtifactUrl(item.url);
    if (!parsed) continue;
    const existing = tvTargets.get(parsed.projectId);
    tvTargets.set(parsed.projectId, {
      canvasId: parsed.canvasId,
      workspaceId: readTvArtifactWorkspaceId(item.url) ?? fallbackWorkspaceId,
      count: (existing?.count ?? 0) + 1,
    });
  }
  return [...tvTargets.entries()]
    .filter(([, info]) => info.count === 1)
    .map(([projectId, info]) => `${projectId}\0${info.canvasId}\0${info.workspaceId ?? ''}`)
    .sort()
    .join('\n');
}

export function parseSingleTvCanvasTargetsKey(key: string): TvCanvasSyncTarget[] {
  if (!key) return [];
  return key.split('\n').map(entry => {
    const [projectId, canvasId, workspaceId] = entry.split('\0');
    return { projectId, canvasId, workspaceId: workspaceId || undefined };
  });
}
