import { isStudioEmbed } from '../../utils/studioEmbed.ts';

export type SuperAgentExecutionMode = 'auto' | 'plan' | 'canvas';
export type SuperAgentPermissionMode = 'on-request' | 'auto';

export interface SuperAgentHandoffPayload {
  prompt: string;
  projectId?: string;
  canvasId?: string;
  files?: File[];
  aspectRatio?: string;
  executionMode?: SuperAgentExecutionMode;
  permissionMode?: SuperAgentPermissionMode;
}

export type SuperAgentMessage = {
  type: 'opentv:super-agent';
} & SuperAgentHandoffPayload;

export function mapExecutionModeForSuperAgent(mode?: string): SuperAgentExecutionMode | undefined {
  if (!mode) return undefined;
  if (mode === 'plan') return 'plan';
  if (mode === 'canvas' || mode === 'canvas-only') return 'canvas';
  if (mode === 'auto') return 'auto';
  return undefined;
}

export function buildSuperAgentMessage(payload: SuperAgentHandoffPayload): SuperAgentMessage {
  const msg: SuperAgentMessage = {
    type: 'opentv:super-agent',
    prompt: payload.prompt,
  };
  if (payload.projectId) msg.projectId = payload.projectId;
  if (payload.canvasId) msg.canvasId = payload.canvasId;
  if (payload.files?.length) msg.files = payload.files;
  if (payload.aspectRatio) msg.aspectRatio = payload.aspectRatio;
  if (payload.executionMode) msg.executionMode = payload.executionMode;
  if (payload.permissionMode) msg.permissionMode = payload.permissionMode;
  return msg;
}

export function postSuperAgentHandoff(payload: SuperAgentHandoffPayload): boolean {
  if (!isStudioEmbed() || typeof window === 'undefined' || window.self === window.top) {
    return false;
  }
  window.parent.postMessage(buildSuperAgentMessage(payload), window.location.origin);
  return true;
}
