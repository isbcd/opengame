/**
 * Cloud adapters bridging multi-platform Bot Channels & Odi Personal Agent
 * to Cloud Super Agent sessions, Shelf attachments, Asset Library bytes, and Web Publications.
 */
import type { ManagedSessionDetail, ManagedSessionSummary } from '../../shared/personal-agent.ts';
import type { CloudDataOwner } from '../../shared/cloud-data-dir.ts';
import type { CloudTrackingBridgeActor } from '../../shared/cloud-tracking-bridge.ts';
import type { AmrPilotSession } from '../auth/amr-pilot-auth.ts';
import { hasMinRole, type AuthContext } from '../contracts/auth.ts';
import { resolveCloudPilotWriteAccess } from '../auth/cloud-pilot-session.ts';
import type { AuthStore } from '../auth/store.ts';
import { CloudError } from '../contracts/errors.ts';
import type { AssetLibraryService } from '../services/asset-library-service.ts';
import type { PersonalAgentProgressEvent, PersonalAgentSessionsPort } from './personal-agent-port.ts';
import type {
  ChannelArtifactSummary,
  ChannelDeployPort,
  ChannelDeployTargetKind,
  ChannelOwner,
  ChannelSuperAgentRunner,
  ChannelSuperAgentTurnResult,
  ChannelUploadedAttachment,
} from './types.ts';

const MAX_CHANNEL_ARTIFACT_BYTES = 15 * 1024 * 1024;
const ASSET_PATH_RE = /\/(?:motion-api|cloud-api|api)\/assets\/([a-zA-Z0-9_-]+)\/versions\/([a-zA-Z0-9_-]+)\/(?:file|media)/;

export interface CloudChannelBridgePort {
  runChannelSuperAgentTurn(
    owner: CloudDataOwner,
    session: AmrPilotSession | undefined,
    input: {
      chatId?: string;
      title: string;
      text: string;
      hiddenInstructions?: string;
      requestId: string;
      model?: string;
      paidGenerationPolicy?: 'auto' | 'ask' | 'forbid';
      attachments?: ChannelUploadedAttachment[];
      onProgress?: (label: string) => Promise<void> | void;
    },
    trackingActor?: CloudTrackingBridgeActor,
  ): Promise<ChannelSuperAgentTurnResult>;
  startChannelSuperAgentTurnAsync?(
    owner: CloudDataOwner,
    session: AmrPilotSession | undefined,
    input: {
      chatId?: string;
      title: string;
      text: string;
      hiddenInstructions?: string;
      requestId: string;
      model?: string;
      paidGenerationPolicy?: 'auto' | 'ask' | 'forbid';
      attachments?: ChannelUploadedAttachment[];
    },
    onSettled: (result: ChannelSuperAgentTurnResult) => Promise<void>,
    onProgress?: (event: { step: string; note?: string; phase: 'worker' }) => Promise<void> | void,
    trackingActor?: CloudTrackingBridgeActor,
  ): Promise<{ chatId: string; state: 'idle' | 'running' | 'waiting' | 'failed' | 'cancelled' }>;
  uploadChannelSuperAgentAttachment?(
    owner: CloudDataOwner,
    input: { chatId?: string; filename: string; mimeType: string; bytes: Buffer },
  ): Promise<ChannelUploadedAttachment>;
  stopChannelSuperAgentTurn(owner: CloudDataOwner, chatId: string): Promise<void>;
  answerChannelSuperAgentApproval(
    owner: CloudDataOwner,
    chatId: string,
    approvalId: string,
    accepted: boolean,
  ): Promise<ChannelSuperAgentTurnResult>;
  getChannelSuperAgentChat(owner: CloudDataOwner, chatId: string): Promise<ChannelSuperAgentTurnResult | null>;
  listChannelSuperAgentChats?(owner: CloudDataOwner): Promise<ManagedSessionSummary[]>;
  inspectChannelSuperAgentChat?(owner: CloudDataOwner, chatId: string): Promise<ManagedSessionDetail | null>;
  renameChannelSuperAgentChat?(owner: CloudDataOwner, chatId: string, title: string): Promise<boolean>;
}

export interface CloudPublicationPort {
  change(actor: AuthContext, projectId: string, action: 'publish' | 'stop'): Promise<{
    publication?: { status?: string; url?: string | null } | null;
  }>;
  status(actor: AuthContext, projectId: string): Promise<{
    active?: { status?: string; url?: string | null } | null;
  }>;
}

export interface CloudPublishApprovalPort {
  require(
    origin: string,
    input: {
      user: string;
      workspace: string;
      kind: ChannelDeployTargetKind;
      project: string;
      action: 'deploy' | 'unpublish';
      parameters: Readonly<Record<string, string>>;
    },
  ): Promise<{ approvalUrl: string; message: string } | null | undefined>;
}

export function createCloudChannelAdapters(deps: {
  cloudBridgeEnabled: boolean;
  loadBridge: () => Promise<CloudChannelBridgePort>;
  resolveChannelSession: (owner: ChannelOwner, channelId: string) => AmrPilotSession | undefined;
  resolveTrackingActor: (owner: ChannelOwner) => Promise<CloudTrackingBridgeActor | undefined>;
  authStore: Pick<AuthStore, 'findMembership'>;
  authMode: AuthContext['authMode'];
  assets: Pick<AssetLibraryService, 'openAssetVersionFile'>;
  publishApprovals: CloudPublishApprovalPort;
  appOrigin: string;
  publication?: CloudPublicationPort;
  designPublication?: CloudPublicationPort;
  motionPublication?: CloudPublicationPort;
}): {
  channelRunner: ChannelSuperAgentRunner;
  channelDeploy: ChannelDeployPort;
  personalAgentSessions: PersonalAgentSessionsPort;
} {
  const toDataOwner = (owner: ChannelOwner): CloudDataOwner => ({
    workspaceId: owner.workspaceId,
    userId: owner.ownerId,
  });

  const channelRunner: ChannelSuperAgentRunner = {
    async runTurn(owner, input) {
      if (!deps.cloudBridgeEnabled) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'Super Agent is not enabled on this server.', { status: 503 });
      }
      const bridge = await deps.loadBridge();
      const session = deps.resolveChannelSession(owner, input.channelId);
      const trackingActor = await deps.resolveTrackingActor(owner).catch(() => /* fail-open: tracking actor is best-effort */ undefined);
      return bridge.runChannelSuperAgentTurn(toDataOwner(owner), session, input, trackingActor);
    },
    async stopTurn(owner, chatId) {
      if (!deps.cloudBridgeEnabled) return;
      const bridge = await deps.loadBridge();
      await bridge.stopChannelSuperAgentTurn(toDataOwner(owner), chatId);
    },
    async answerApproval(owner, chatId, approvalId, accepted) {
      if (!deps.cloudBridgeEnabled) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'Super Agent is not enabled on this server.', { status: 503 });
      }
      const bridge = await deps.loadBridge();
      return bridge.answerChannelSuperAgentApproval(toDataOwner(owner), chatId, approvalId, accepted);
    },
    async getChat(owner, chatId) {
      if (!deps.cloudBridgeEnabled) return null;
      const bridge = await deps.loadBridge();
      return bridge.getChannelSuperAgentChat(toDataOwner(owner), chatId);
    },
    async uploadAttachment(owner, input) {
      if (!deps.cloudBridgeEnabled) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'Super Agent is not enabled on this server.', { status: 503 });
      }
      const bridge = await deps.loadBridge();
      if (!bridge.uploadChannelSuperAgentAttachment) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'Attachment upload is unavailable on this server.', { status: 503 });
      }
      return bridge.uploadChannelSuperAgentAttachment(toDataOwner(owner), input);
    },
    async readArtifactBytes(owner, _chatId, artifact: ChannelArtifactSummary) {
      let assetId = artifact.assetId;
      let versionId = artifact.versionId;
      if (!assetId || !versionId) {
        const candidateUrl = artifact.downloadUrl ?? artifact.previewUrl ?? artifact.url ?? '';
        const match = ASSET_PATH_RE.exec(candidateUrl);
        if (match) {
          assetId = assetId || match[1];
          versionId = versionId || match[2];
        }
      }
      if (!assetId || !versionId) return null;
      try {
        const membership = await deps.authStore.findMembership(owner.workspaceId, owner.ownerId);
        if (!membership) return null;
        const actor: AuthContext = {
          workspaceId: owner.workspaceId,
          userId: owner.ownerId,
          role: membership.role,
          scopes: ['projects:read', 'assets:read'],
          authMode: deps.authMode,
          authMethod: 'session_cookie',
          entry: 'web',
        };
        const opened = await deps.assets.openAssetVersionFile(
          actor,
          { assetId, versionId },
          { allowTrash: true, maxBytes: MAX_CHANNEL_ARTIFACT_BYTES },
        );
        const chunks: Buffer[] = [];
        for await (const chunk of opened.body) {
          chunks.push(Buffer.from(chunk));
        }
        return {
          bytes: Buffer.concat(chunks),
          mimeType: opened.metadata.mimeType || artifact.mimeType || 'application/octet-stream',
          filename: opened.metadata.filename || artifact.title || `artifact-${assetId}`,
        };
      } catch {
        // fail-open: unreadable or deleted library artifact resolves to null.
        return null;
      }
    },
  };

  const pickPublicationService = (kind: ChannelDeployTargetKind) =>
    kind === 'game' ? deps.publication : kind === 'design' ? deps.designPublication : deps.motionPublication;

  const channelDeploy: ChannelDeployPort = {
    async publishProject(owner, input) {
      const membership = await deps.authStore.findMembership(owner.workspaceId, owner.ownerId);
      if (!membership || !hasMinRole(membership, 'editor')) {
        throw new CloudError('FORBIDDEN', 'Editor role or higher is required to deploy.', { status: 403 });
      }
      const actor: AuthContext = {
        workspaceId: owner.workspaceId,
        userId: owner.ownerId,
        role: membership.role,
        scopes: ['projects:read', 'projects:write', 'mcp:tools'],
        authMode: deps.authMode,
        authMethod: 'session_cookie',
        entry: 'web',
        effectiveWriteAccess: await resolveCloudPilotWriteAccess(deps.authStore, toDataOwner(owner), { authMode: deps.authMode }) ? 'writable' : 'read_only',
      };
      const svc = pickPublicationService(input.targetKind);
      if (!svc) {
        return { status: 'not_published', targetKind: input.targetKind, projectId: input.projectId, message: 'Publishing is unavailable for this project type.' };
      }
      if (input.requireApproval) {
        const required = await deps.publishApprovals.require(deps.appOrigin, {
          user: owner.ownerId,
          workspace: owner.workspaceId,
          kind: input.targetKind,
          project: input.projectId,
          action: 'deploy',
          parameters: { mode: 'publish', channel: input.channelPlatform },
        });
        if (required) {
          return {
            status: 'approval_required',
            targetKind: input.targetKind,
            projectId: input.projectId,
            approvalUrl: required.approvalUrl,
            message: required.message,
          };
        }
      }
      const res = await svc.change(actor, input.projectId, 'publish');
      const rec = res.publication;
      return {
        status: rec?.status === 'published' ? 'published' : 'not_published',
        url: rec?.url ?? null,
        targetKind: input.targetKind,
        projectId: input.projectId,
      };
    },
    async stopPublication(owner, input) {
      const membership = await deps.authStore.findMembership(owner.workspaceId, owner.ownerId);
      if (!membership || !hasMinRole(membership, 'editor')) {
        throw new CloudError('FORBIDDEN', 'Editor role or higher is required to stop deployments.', { status: 403 });
      }
      const actor: AuthContext = {
        workspaceId: owner.workspaceId,
        userId: owner.ownerId,
        role: membership.role,
        scopes: ['projects:read', 'projects:write'],
        authMode: deps.authMode,
        authMethod: 'session_cookie',
        entry: 'web',
        effectiveWriteAccess: await resolveCloudPilotWriteAccess(deps.authStore, toDataOwner(owner), { authMode: deps.authMode }) ? 'writable' : 'read_only',
      };
      const svc = pickPublicationService(input.targetKind);
      if (!svc) return { status: 'not_published', targetKind: input.targetKind, projectId: input.projectId };
      if (input.requireApproval) {
        const required = await deps.publishApprovals.require(deps.appOrigin, {
          user: owner.ownerId,
          workspace: owner.workspaceId,
          kind: input.targetKind,
          project: input.projectId,
          action: 'unpublish',
          parameters: { mode: 'stop', ...(input.channelPlatform ? { channel: input.channelPlatform } : {}) },
        });
        if (required) {
          return {
            status: 'approval_required',
            targetKind: input.targetKind,
            projectId: input.projectId,
            approvalUrl: required.approvalUrl,
            message: required.message,
          };
        }
      }
      try {
        await svc.change(actor, input.projectId, 'stop');
      } catch (err) {
        if (err instanceof CloudError && (err.code === 'NOT_FOUND' || err.status === 404)) {
          return { status: 'not_published', targetKind: input.targetKind, projectId: input.projectId };
        }
        throw err;
      }
      return { status: 'stopped', targetKind: input.targetKind, projectId: input.projectId };
    },
    async getPublicationStatus(owner, input) {
      const membership = await deps.authStore.findMembership(owner.workspaceId, owner.ownerId);
      if (!membership) {
        return { status: 'not_published', targetKind: input.targetKind, projectId: input.projectId };
      }
      const actor: AuthContext = {
        workspaceId: owner.workspaceId,
        userId: owner.ownerId,
        role: membership.role,
        scopes: ['projects:read'],
        authMode: deps.authMode,
        authMethod: 'session_cookie',
        entry: 'web',
      };
      const svc = pickPublicationService(input.targetKind);
      if (!svc) return { status: 'not_published', targetKind: input.targetKind, projectId: input.projectId };
      const st = await svc.status(actor, input.projectId);
      return {
        status: st.active?.status === 'published' ? 'published' : 'not_published',
        url: st.active?.url ?? null,
        targetKind: input.targetKind,
        projectId: input.projectId,
      };
    },
  };

  const personalAgentSessions: PersonalAgentSessionsPort = {
    async listSessions(owner) {
      if (!deps.cloudBridgeEnabled) return [];
      const bridge = await deps.loadBridge();
      return bridge.listChannelSuperAgentChats?.(toDataOwner(owner)) ?? [];
    },
    async inspectSession(owner, chatId) {
      if (!deps.cloudBridgeEnabled) return null;
      const bridge = await deps.loadBridge();
      return bridge.inspectChannelSuperAgentChat?.(toDataOwner(owner), chatId) ?? null;
    },
    async searchSessions(owner, query) {
      const all = await personalAgentSessions.listSessions(owner);
      const needle = query.trim().toLowerCase();
      if (!needle) return all;
      return all.filter((s) =>
        s.title.toLowerCase().includes(needle)
        || (s.previewText?.toLowerCase().includes(needle) ?? false)
        || (s.latestArtifactTitle?.toLowerCase().includes(needle) ?? false)
        || s.chatId.toLowerCase().includes(needle),
      );
    },
    createAndRunSession(owner, input) {
      return channelRunner.runTurn(owner, {
        channelId: input.channelId ?? 'personal-agent',
        title: input.title,
        text: input.text,
        hiddenInstructions: input.hiddenInstructions,
        requestId: input.requestId,
        model: input.model,
        paidGenerationPolicy: input.paidGenerationPolicy,
        attachments: input.attachments,
      });
    },
    sendToSession(owner, input) {
      return channelRunner.runTurn(owner, {
        channelId: input.channelId ?? 'personal-agent',
        chatId: input.chatId,
        title: input.title ?? input.text.slice(0, 48),
        text: input.text,
        hiddenInstructions: input.hiddenInstructions,
        requestId: input.requestId,
        model: input.model,
        paidGenerationPolicy: input.paidGenerationPolicy,
        attachments: input.attachments,
      });
    },
    async startAsyncSession(owner, input, onSettled, onProgress?: (event: PersonalAgentProgressEvent) => Promise<void> | void) {
      if (!deps.cloudBridgeEnabled) {
        throw new CloudError('SERVICE_UNAVAILABLE', 'Super Agent is not enabled on this server.', { status: 503 });
      }
      const bridge = await deps.loadBridge();
      const channelId = input.channelId ?? 'personal-agent';
      const session = deps.resolveChannelSession(owner, channelId);
      const trackingActor = await deps.resolveTrackingActor(owner).catch(() => /* fail-open: tracking actor is best-effort */ undefined);
      if (bridge.startChannelSuperAgentTurnAsync) {
        return bridge.startChannelSuperAgentTurnAsync(
          toDataOwner(owner),
          session,
          {
            chatId: input.chatId,
            title: input.title,
            text: input.text,
            hiddenInstructions: input.hiddenInstructions,
            requestId: input.requestId,
            model: input.model,
            paidGenerationPolicy: input.paidGenerationPolicy,
            attachments: input.attachments,
          },
          onSettled,
          onProgress,
          trackingActor,
        );
      }
      const settled = await bridge.runChannelSuperAgentTurn(
        toDataOwner(owner),
        session,
        {
          chatId: input.chatId,
          title: input.title,
          text: input.text,
          hiddenInstructions: input.hiddenInstructions,
          requestId: input.requestId,
          model: input.model,
          paidGenerationPolicy: input.paidGenerationPolicy,
          attachments: input.attachments,
        },
        trackingActor,
      );
      void onSettled(settled);
      return { chatId: settled.chatId, state: settled.state };
    },
    stopSession: (owner, chatId) => channelRunner.stopTurn(owner, chatId),
    answerSessionApproval: (owner, chatId, approvalId, accepted) =>
      channelRunner.answerApproval(owner, chatId, approvalId, accepted),
    async renameSession(owner, chatId, title) {
      if (!deps.cloudBridgeEnabled) return false;
      const bridge = await deps.loadBridge();
      return bridge.renameChannelSuperAgentChat?.(toDataOwner(owner), chatId, title) ?? false;
    },
  };

  return { channelRunner, channelDeploy, personalAgentSessions };
}
