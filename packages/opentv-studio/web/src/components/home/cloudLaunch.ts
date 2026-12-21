import type { NavigateFunction } from 'react-router';
import { cloudScope } from '@/api/cloud';
import { isApiMounted } from '@/api/transport';
import { getHost } from '@/host';
import { buildWorkspacePath } from '@/router/paths';
import { useAppStore } from '@/store/useAppStore';
import {
  buildSuperAgentMessage,
  mapExecutionModeForSuperAgent,
  postSuperAgentHandoff,
  type SuperAgentExecutionMode,
  type SuperAgentHandoffPayload,
  type SuperAgentMessage,
  type SuperAgentPermissionMode,
} from './superAgentHandoff';

export {
  buildSuperAgentMessage,
  mapExecutionModeForSuperAgent,
  postSuperAgentHandoff,
  type SuperAgentExecutionMode,
  type SuperAgentHandoffPayload,
  type SuperAgentMessage,
  type SuperAgentPermissionMode,
};

export async function launchCloudPrompt(options: {
  prompt: string;
  files?: File[];
  aspectRatio?: string;
  executionMode?: string;
  permissionMode?: SuperAgentPermissionMode;
  createProject: (input: { name: string }) => Promise<{ id: string; activeCanvasId?: string; canvases?: Array<{ id: string }> } | null | undefined>;
  navigate: NavigateFunction;
  setCreating: (busy: boolean) => void;
  onSuccess: () => void;
  onError: (message: string) => void;
  fallbackError: string;
}): Promise<void> {
  options.setCreating(true);
  try {
    // Embedded cloud Home 0->1 hands off directly to the host SuperAgent without
    // pre-creating an empty TV project or passing projectId/canvasId.
    const handedOff = postSuperAgentHandoff({
      prompt: options.prompt,
      files: options.files?.length ? options.files : undefined,
      aspectRatio: options.aspectRatio,
      executionMode: mapExecutionModeForSuperAgent(options.executionMode),
      permissionMode: options.permissionMode,
    });
    if (handedOff) {
      options.onSuccess();
      return;
    }

    const created = await options.createProject({ name: options.prompt.slice(0, 40) });
    const cid = created?.activeCanvasId || created?.canvases?.[0]?.id;
    if (!created || !cid) return;
    const state = useAppStore.getState();
    state.addNode('text', { data: { prompt: options.prompt } });
    await state.saveActiveCanvas(true);
    void options.navigate(buildWorkspacePath(created.id, 'canvas', cid));
    const activeScope = cloudScope();
    if (isApiMounted() && activeScope) {
      void getHost().invoke('events@1', 'publish', {
        topic: 'opentv:director.turn',
        payload: {
          workspaceId: activeScope.id,
          projectId: created.id,
          canvasId: cid,
          sessionId: crypto.randomUUID(),
          prompt: options.prompt,
        },
      });
    }
    options.onSuccess();
  } catch (err) {
    options.onError(err instanceof Error ? err.message : options.fallbackError);
  } finally {
    options.setCreating(false);
  }
}
