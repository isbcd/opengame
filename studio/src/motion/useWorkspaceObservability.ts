import { useEffect } from 'react';
import { setObservabilityContext } from '@openmotion/observability/browser';
import type { WorkspacePage } from './workspacePageRouting';

export function useWorkspaceObservability(page: WorkspacePage, templatesPage: boolean, projectId?: string, sessionId?: string) {
  const { settings, assets: assetsOpen, skills: skillsOpen } = page;
  useEffect(() => {
    const activePage = settings
      ? `settings:${settings}`
      : assetsOpen
        ? 'assets'
        : skillsOpen
          ? 'skills'
          : templatesPage
            ? 'templates'
            : page.notFound
              ? 'not_found'
              : page.motion
              ? 'motion'
              : page.explore
                ? 'explore'
                : page.modelOverview
                  ? 'model_overview'
                  : page.modelHub
                    ? 'model_hub'
                    : page.designScene
                      ? 'design_scene'
                      : page.studio || page.shortDrama
                        ? 'creative_studio'
                        : 'editor';
    setObservabilityContext({
      projectId: projectId ?? null,
      sessionId: sessionId ?? null,
      page: activePage,
    });
  }, [projectId, sessionId, settings, assetsOpen, skillsOpen, templatesPage, page.notFound, page.motion, page.explore, page.modelOverview, page.modelHub, page.designScene, page.studio, page.shortDrama]);
}
