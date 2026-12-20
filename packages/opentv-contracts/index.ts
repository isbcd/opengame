/**
 * Pure TypeScript contracts shared across the OpenGame host shell (`opengame-api`, `studio/`)
 * and the independent OpenTV service (`services/opentv-api`) / frontend (`packages/opentv-studio`).
 *
 * Boundary rule: types and protocol constants ONLY — no DB schemas, no ORM models, no business logic.
 * Aligned with `infra-handshake-contract.md` (single-repo multi-service architecture).
 */

export const OPENTV_API_PREFIX = '/api/opentv' as const;
export const OPENTV_APP_PREFIX = '/opentv-app' as const;
export const OPENTV_PREVIEW_PREFIX = '/r' as const;
export const OPENTV_WORKSPACE_HEADER = 'x-od-workspace-id' as const;

/** Contract ① (`opentv-api` -> host `opengame-api` internal Session Resolve). */
export const HOST_SESSION_RESOLVE_PATH = '/api/internal/session/resolve' as const;
export const INTERNAL_SERVICE_TOKEN_HEADER = 'x-internal-service-token' as const;

/** Contract ② (`opengame-api` SuperAgent -> `opentv-api` internal HTTP API). */
export const OPENTV_INTERNAL_PREFIX = '/api/internal/opentv' as const;

export interface TvSessionResolveWorkspace {
  workspaceId: string;
  memberId?: string;
  role?: string;
  writable: boolean;
  frozen?: boolean;
}

export interface TvSessionResolveIdentity {
  authenticated: boolean;
  authUserId: string;
  appUserId: string;
  activeWorkspaceId?: string;
  workspaces: TvSessionResolveWorkspace[];
  frozen?: boolean;
  sessionId?: string;
}

export interface TvSessionResolveResponse {
  identity: TvSessionResolveIdentity | null;
}

export interface TvSuperAgentCreateCanvasRequest {
  requestId: string;
  workspaceId: string;
  name: string;
  initialPrompt?: string;
}

export interface TvSuperAgentCanvasSummary {
  projectId: string;
  canvasId: string;
  name: string;
  embedPath: string;
}

/** Thin-adapter iframe postMessage contract between `studio/` and `packages/opentv-studio/`. */
export interface TvStudioHostSyncMessage {
  type: 'opentv:host-sync';
  theme: 'light' | 'dark';
  locale: 'zh-CN' | 'en';
  workspaceId?: string;
}

export interface TvStudioAuthRequiredMessage {
  type: 'opentv:auth-required';
  returnPath?: string;
}

export interface TvStudioNavigateMessage {
  type: 'opentv:navigate';
  path: string;
}

export interface TvStudioRouteMessage {
  type: 'opentv:route';
  path: string;
}

export interface TvStudioSuperAgentLaunchMessage {
  type: 'opentv:super-agent';
  prompt: string;
  projectId: string;
  canvasId: string;
}

export type TvStudioEmbedMessage =
  | TvStudioHostSyncMessage
  | TvStudioAuthRequiredMessage
  | TvStudioNavigateMessage
  | TvStudioRouteMessage
  | TvStudioSuperAgentLaunchMessage;
