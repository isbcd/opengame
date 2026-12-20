import { randomUUID } from 'node:crypto';
import {
  CHANNEL_SLASH_COMMANDS,
  type ChannelSimulateResult,
} from '../../shared/channels.ts';
import { DEFAULT_PERSONAL_AGENT_NAME } from '../../shared/personal-agent.ts';
import { getChannelAdapter } from './adapters/index.ts';
import { generatePairingCode } from './crypto.ts';
import { createChannelInteraction } from './interaction.ts';
import type {
  PersonalAgentChannelPort,
} from '../personal-agent/types.ts';
import type {
  ChannelAdapter,
  ChannelArtifactSummary,
  ChannelCollaborationPort,
  ChannelCoordinatorPort,
  ChannelDeployPort,
  ChannelDeployTargetKind,
  ChannelLogger,
  ChannelOwner,
  ChannelStorePort,
  ChannelSuperAgentRunner,
  ChannelSuperAgentTurnResult,
  ChannelUploadedAttachment,
  DecryptedChannel,
  InboundChannelEvent,
  OutboundChannelMessage,
  OutboundLinkItem,
  OutboundMediaItem,
} from './types.ts';

const MAX_MEDIA_BYTES = 15 * 1024 * 1024;
const MAX_MEDIA_COUNT = 3;
const PAIRING_TTL_MS = 24 * 60 * 60 * 1000;

export type ChannelRouterDeps = {
  store: ChannelStorePort;
  coordinator: ChannelCoordinatorPort;
  runner: ChannelSuperAgentRunner;
  deploy?: ChannelDeployPort;
  collaboration?: ChannelCollaborationPort;
  personalAgent?: PersonalAgentChannelPort;
  publicOrigin: string;
  previewOrigin?: string;
  logger?: ChannelLogger;
  fetchImpl?: typeof fetch;
};

type ParsedCommand = {
  command: string;
  args: string;
};

function parseSlashCommand(text: string): ParsedCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = /^\/([a-zA-Z][a-zA-Z0-9_-]{0,31})(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  return {
    command: match[1]!.toLowerCase(),
    args: (match[2] ?? '').trim(),
  };
}

function ownerOf(channel: DecryptedChannel): ChannelOwner {
  return { workspaceId: channel.workspaceId, ownerId: channel.ownerId };
}

function absoluteUrl(raw: string | undefined, publicOrigin: string, previewOrigin?: string): string | undefined {
  if (!raw) return undefined;
  if (/^https?:\/\//i.test(raw)) return raw;
  const base = raw.startsWith('/design-preview/') || raw.startsWith('/share/')
    ? (previewOrigin || publicOrigin)
    : publicOrigin;
  try {
    return new URL(raw, base).toString();
  } catch {
    return undefined;
  }
}

function resolveProjectTargetFromArtifacts(
  artifacts: readonly ChannelArtifactSummary[],
  requestedKind?: ChannelDeployTargetKind,
  requestedProjectId?: string,
): { targetKind: ChannelDeployTargetKind; projectId: string } | null {
  if (requestedProjectId) {
    return {
      targetKind: requestedKind ?? 'game',
      projectId: requestedProjectId,
    };
  }
  const kindMap: Record<string, ChannelDeployTargetKind> = {
    'game-project': 'game',
    'design-project': 'design',
    'motion-project': 'motion',
  };
  const reversed = [...artifacts].reverse();
  for (const art of reversed) {
    const mapped = kindMap[art.kind];
    if (!mapped || !art.projectId) continue;
    if (!requestedKind || requestedKind === mapped) {
      return { targetKind: mapped, projectId: art.projectId };
    }
  }
  return null;
}

function buildHiddenInstructions(channel: DecryptedChannel): string {
  return [
    `You are responding through an external ${channel.platform} bot channel.`,
    'Keep replies concise, clear, and well-structured for chat apps.',
    'Use the full suite of available OpenDesign MCP tools (image, video, audio, 3D, website/design, and game creation).',
    'Always present every created or updated deliverable with opendesign_present so preview links and media attachments reach the user.',
    'When the user asks to deploy or share a public link, tell them they can run /deploy right here after the project is ready.',
    'When the user asks to invite collaborators, tell them they can run /invite right here.',
  ].join(' ');
}

function formatArtifactsLinks(
  result: ChannelSuperAgentTurnResult,
  publicOrigin: string,
  previewOrigin?: string,
): OutboundLinkItem[] {
  const links: OutboundLinkItem[] = [];
  const seen = new Set<string>();
  const add = (label: string, url: string | undefined) => {
    if (!url || seen.has(url) || !/^https?:\/\//i.test(url)) return;
    seen.add(url);
    links.push({ label, url });
  };

  for (const art of result.artifacts) {
    if (art.kind === 'game-project' && art.projectId) {
      add(
        art.title ? `Play ${art.title}` : 'Open Game Studio',
        `${publicOrigin.replace(/\/+$/, '')}/studios/game?game=${encodeURIComponent(art.projectId)}`,
      );
    } else if (art.kind === 'design-project' && art.projectId) {
      const preview = absoluteUrl(art.url, publicOrigin, previewOrigin);
      add(
        art.title ? `Preview ${art.title}` : 'Preview Website / Design',
        preview ?? `${publicOrigin.replace(/\/+$/, '')}/design/projects/${encodeURIComponent(art.projectId)}`,
      );
    } else if (art.kind === 'motion-project' && art.projectId) {
      const sessionQuery = art.sessionId ? `?session=${encodeURIComponent(art.sessionId)}` : '';
      add(
        art.title ? `Edit ${art.title}` : 'Open Motion Editor',
        `${publicOrigin.replace(/\/+$/, '')}/editor/${encodeURIComponent(art.projectId)}${sessionQuery}`,
      );
    } else if (art.kind === 'motion-export') {
      add(art.title ? `Download ${art.title}` : 'Download Video', absoluteUrl(art.downloadUrl ?? art.url, publicOrigin, previewOrigin));
    } else if (art.kind === 'asset-image' || art.kind === 'asset-video' || art.kind === 'asset-audio') {
      const assetPath = art.assetId && art.versionId
        ? `/motion-api/assets/${encodeURIComponent(art.assetId)}/versions/${encodeURIComponent(art.versionId)}/file?download=1`
        : undefined;
      const fallbackLabel = art.kind === 'asset-video' ? 'Download Video' : art.kind === 'asset-audio' ? 'Download Audio' : 'Download Image';
      add(
        art.title ? `Download ${art.title}` : fallbackLabel,
        absoluteUrl(art.downloadUrl ?? art.previewUrl ?? art.url ?? assetPath, publicOrigin, previewOrigin),
      );
    } else if (art.downloadUrl || art.url) {
      add(
        art.title ? `Open ${art.title}` : 'Open Deliverable',
        absoluteUrl(art.downloadUrl ?? art.url, publicOrigin, previewOrigin),
      );
    }
  }

  add('Open in Super Agent', `${publicOrigin.replace(/\/+$/, '')}/agent/${encodeURIComponent(result.chatId)}`);
  return links.slice(0, 6);
}

async function resolveMediaForReply(
  deps: ChannelRouterDeps,
  owner: ChannelOwner,
  chatId: string,
  artifacts: readonly ChannelArtifactSummary[],
): Promise<OutboundMediaItem[]> {
  if (!deps.runner.readArtifactBytes || !chatId) return [];
  const media: OutboundMediaItem[] = [];
  const seen = new Set<string>();
  const deduped = artifacts.filter((a) => {
    const key = a.assetId && a.versionId ? `${a.assetId}:${a.versionId}` : a.id;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return (
      a.kind === 'asset-image'
      || a.kind === 'asset-video'
      || a.kind === 'asset-audio'
      || a.kind === 'motion-export'
      || ((a.kind === 'presentation-deck' || a.kind === 'file') && Boolean(a.assetId && a.versionId))
    );
  });
  for (const art of deduped.slice(-MAX_MEDIA_COUNT)) {
    try {
      const loaded = await deps.runner.readArtifactBytes(owner, chatId, art);
      if (!loaded || loaded.bytes.byteLength === 0 || loaded.bytes.byteLength > MAX_MEDIA_BYTES) continue;
      const kind: OutboundMediaItem['kind'] = art.kind === 'asset-video' || art.kind === 'motion-export'
        ? 'video'
        : art.kind === 'asset-audio'
          ? 'audio'
          : art.kind === 'asset-image'
            ? 'image'
            : 'file';
      media.push({
        kind,
        filename: loaded.filename,
        mimeType: loaded.mimeType,
        bytes: loaded.bytes,
      });
    } catch {
      // Skip unreadable artifacts without failing the text reply.
    }
  }
  return media;
}

export function createChannelRouter(deps: ChannelRouterDeps) {
  const { store, coordinator, runner, deploy, collaboration, publicOrigin, previewOrigin, logger } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const chatTurnSeq = new Map<string, number>();

  async function emitReplies(
    channel: DecryptedChannel,
    event: InboundChannelEvent,
    messages: OutboundChannelMessage[],
    dryRun: boolean,
    adapter: ChannelAdapter,
    superAgentChatId?: string,
  ): Promise<ChannelSimulateResult['replies']> {
    const out: ChannelSimulateResult['replies'] = [];
    for (const msg of messages) {
      out.push({
        ...(msg.title ? { title: msg.title } : {}),
        text: msg.text,
        ...(msg.links && msg.links.length > 0 ? { links: msg.links } : {}),
        ...(msg.media && msg.media.length > 0 ? { mediaCount: msg.media.length } : {}),
        ...(msg.actions && msg.actions.length > 0 ? { actions: msg.actions } : {}),
      });
      if (!dryRun) {
        try {
          await adapter.sendMessage(channel, msg, fetchImpl);
          await store.recordMessage({
            channelId: channel.id,
            direction: 'outbound',
            externalChatId: event.chatId,
            externalSenderId: event.senderId,
            superAgentChatId: superAgentChatId ?? null,
            summary: msg.text.slice(0, 400),
            status: 'sent',
          });
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : 'Failed to deliver reply';
          logger?.warn('Channel outbound delivery failed', { channelId: channel.id, platform: channel.platform, error: errMsg });
          await store.recordMessage({
            channelId: channel.id,
            direction: 'outbound',
            externalChatId: event.chatId,
            externalSenderId: event.senderId,
            superAgentChatId: superAgentChatId ?? null,
            summary: msg.text.slice(0, 400),
            status: 'failed',
            error: errMsg,
          });
        }
      }
    }
    return out;
  }

  async function formatTurnResult(
    owner: ChannelOwner,
    event: InboundChannelEvent,
    result: ChannelSuperAgentTurnResult,
    dryRun: boolean,
  ): Promise<OutboundChannelMessage> {
    const baseMeta = event.contextMeta;
    if (result.state === 'waiting' && result.approvals.length > 0) {
      const approval = result.approvals[0]!;
      const creditLine = approval.estimatedCredits !== undefined
        ? `\nEstimated credits: ${approval.estimatedCredits}`
        : '';
      return {
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title: 'Approval required',
        text: `${approval.title}${approval.target ? ` (${approval.target})` : ''}${creditLine}\n\nReply /approve to continue or /reject to cancel.`,
        actions: [
          { id: approval.id, label: 'Approve', kind: 'approve' },
          { id: approval.id, label: 'Reject', kind: 'reject' },
        ],
        links: [{ label: 'Open in Super Agent', url: `${publicOrigin.replace(/\/+$/, '')}/agent/${encodeURIComponent(result.chatId)}` }],
        contextMeta: baseMeta,
      };
    }

    if (result.state === 'failed') {
      return {
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title: 'Task failed',
        text: result.error || 'Super Agent could not finish this request.',
        links: [{ label: 'Inspect in Studio', url: `${publicOrigin.replace(/\/+$/, '')}/agent/${encodeURIComponent(result.chatId)}` }],
        contextMeta: baseMeta,
      };
    }

    if (result.state === 'cancelled') {
      return {
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        text: 'Stopped the current task.',
        links: [{ label: 'Open in Super Agent', url: `${publicOrigin.replace(/\/+$/, '')}/agent/${encodeURIComponent(result.chatId)}` }],
        contextMeta: baseMeta,
      };
    }

    const links = formatArtifactsLinks(result, publicOrigin, previewOrigin);
    const media = dryRun ? [] : await resolveMediaForReply(deps, owner, result.chatId, result.artifacts);
    const text = result.assistantText.trim() || 'Done! Check the links below for your outputs.';
    const hasDeployableProject = result.artifacts.some(
      (a) => (a.kind === 'game-project' || a.kind === 'design-project' || a.kind === 'motion-project') && Boolean(a.projectId),
    );
    return {
      chatId: event.chatId,
      threadId: event.threadId,
      replyToMessageId: event.messageId,
      text,
      links,
      ...(media.length > 0 ? { media } : {}),
      ...(hasDeployableProject ? { actions: [{ id: result.chatId, label: 'Deploy live link', kind: 'deploy' }] } : {}),
      contextMeta: baseMeta,
    };
  }

  async function handleInbound(
    channel: DecryptedChannel,
    event: InboundChannelEvent,
    options?: { dryRun?: boolean; adapter?: ChannelAdapter },
  ): Promise<ChannelSimulateResult> {
    const dryRun = Boolean(options?.dryRun);
    const adapter = options?.adapter ?? getChannelAdapter(channel.platform);
    const owner = ownerOf(channel);

    // 1. Deduplicate retried platform events.
    if (!dryRun && event.eventId) {
      const claimed = await coordinator.claimEventDedup(channel.id, event.eventId, 300);
      if (!claimed) {
        return { handled: false, ignoredReason: 'duplicate_event', replies: [] };
      }
      void store.updateRuntimeState(channel.id, { lastEventAt: new Date().toISOString() }).catch(() => {});
    }

    const parsed = parseSlashCommand(event.text);
    const isJoinCommand = parsed?.command === 'join';

    // 2. Enforce group @mention guard (slash commands bypass it so /help always works).
    if (event.chatType === 'group' && channel.config.groupRequireMention && !event.isMentioned && !parsed && !event.interactionAction) {
      return { handled: false, ignoredReason: 'mention_required', replies: [] };
    }

    // 3. Handle /join <code> BEFORE access control so invited collaborators can self-enroll.
    if (isJoinCommand) {
      const code = parsed!.args.trim().toUpperCase();
      if (!code) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: 'Usage: /join <INVITE_CODE>',
          contextMeta: event.contextMeta,
        }], dryRun, adapter);
        return { handled: true, command: 'join', replies };
      }
      const pairing = await store.findPairingByCode(channel.id, code);
      if (!pairing || pairing.kind !== 'collaborator_invite' || pairing.status !== 'pending' || Date.parse(pairing.expiresAt) < Date.now()) {
        if (pairing && pairing.status === 'pending' && Date.parse(pairing.expiresAt) < Date.now()) {
          await store.updatePairingStatus(channel.id, pairing.id, 'expired');
        }
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: 'That invite code is invalid or expired. Ask the workspace owner for a new /invite code.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter);
        return { handled: true, command: 'join', replies };
      }
      const nextAllowed = [...new Set([...channel.config.allowedSenders, event.senderId])];
      const nextCollaborators = [...new Set([...(channel.config.collaboratorSenders ?? []), event.senderId])];
      await store.update(owner, channel.id, {
        config: {
          ...channel.config,
          allowedSenders: nextAllowed,
          collaboratorSenders: nextCollaborators,
        },
      });
      await store.updatePairingStatus(channel.id, pairing.id, 'used');
      const replies = await emitReplies(channel, event, [{
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title: 'Access granted',
        text: 'Welcome! You can now chat with Super Agent in this channel. Try /help to see what you can create and deploy.',
        contextMeta: event.contextMeta,
      }], dryRun, adapter);
      return { handled: true, command: 'join', replies };
    }

    // 4. Access policy check (pairing / allowlist / open).
    if (!dryRun && channel.config.accessPolicy !== 'open') {
      const allowed = channel.config.allowedSenders.includes(event.senderId);
      if (!allowed) {
        if (channel.config.accessPolicy === 'allowlist') {
          await store.recordMessage({
            channelId: channel.id,
            externalEventId: event.eventId,
            direction: 'inbound',
            externalChatId: event.chatId,
            externalSenderId: event.senderId,
            summary: event.text.slice(0, 400),
            status: 'ignored',
            error: 'Sender not in allowlist',
          });
          const replies = await emitReplies(channel, event, [{
            chatId: event.chatId,
            threadId: event.threadId,
            replyToMessageId: event.messageId,
            text: 'You do not have access to this bot yet. Ask the owner to add your user ID or send you a /invite code.',
            contextMeta: event.contextMeta,
          }], dryRun, adapter);
          return { handled: false, ignoredReason: 'not_allowed', replies };
        }

        // First-DM owner auto-claim when enabled (OpenClaw-style zero-friction setup).
        if (
          channel.config.accessPolicy === 'pairing'
          && channel.config.autoClaimOwner
          && event.chatType === 'dm'
          && channel.config.allowedSenders.length === 0
        ) {
          const nextConfig = {
            ...channel.config,
            allowedSenders: [event.senderId],
          };
          await store.update(owner, channel.id, { config: nextConfig }).catch(() => null);
          channel = { ...channel, config: nextConfig };
        } else if (channel.config.accessPolicy === 'pairing') {
          // pairing mode
          let pairing = await store.findPendingPairingBySender(channel.id, event.senderId);
          if (!pairing || Date.parse(pairing.expiresAt) < Date.now()) {
            pairing = await store.createPairing({
              channelId: channel.id,
              kind: 'pairing_request',
              code: generatePairingCode(8),
              externalSenderId: event.senderId,
              externalSenderName: event.senderName ?? null,
              role: 'collaborator',
              expiresAt: new Date(Date.now() + PAIRING_TTL_MS).toISOString(),
            });
          }
          const replies = await emitReplies(channel, event, [{
            chatId: event.chatId,
            threadId: event.threadId,
            replyToMessageId: event.messageId,
            title: 'Pairing required',
            text: `Your pairing code is: ${pairing.code}\n\nAsk the owner to approve it in Studio → Channels (expires in 24 hours).`,
            contextMeta: event.contextMeta,
          }], dryRun, adapter);
          return { handled: false, ignoredReason: 'pairing_required', replies };
        }
      }
    }

    if (!dryRun) {
      await store.recordMessage({
        channelId: channel.id,
        externalEventId: event.eventId,
        direction: 'inbound',
        externalChatId: event.chatId,
        externalSenderId: event.senderId,
        summary: event.text.slice(0, 400),
        status: 'received',
      });
    }

    // 5. Determine effective slash command or interaction action.
    const actionKind = event.interactionAction?.kind;
    const cmd = actionKind ?? parsed?.command;
    const cmdArgs = event.interactionAction?.targetId ?? parsed?.args ?? '';

    const existingSession = await store.getSession(channel.id, event.threadKey);

    // 5a. Unified Personal Agent routing for owner DMs (collaborators, groups,
    // open bots, /invite, and direct_session channels remain strictly isolated).
    const isCollaborator = (channel.config.collaboratorSenders ?? []).includes(event.senderId);
    const shouldRoutePersonalAgent = Boolean(deps.personalAgent)
      && channel.config.routingMode !== 'direct_session'
      && event.chatType === 'dm'
      && cmd !== 'invite'
      && !isCollaborator
      && (dryRun || channel.config.accessPolicy !== 'open');

    if (shouldRoutePersonalAgent && deps.personalAgent) {
      const seqKey = `${channel.id}:${event.chatId}`;
      const mySeq = (chatTurnSeq.get(seqKey) ?? 0) + 1;
      chatTurnSeq.set(seqKey, mySeq);

      const recordOutbound = async (
        msg: OutboundChannelMessage,
        status: 'sent' | 'failed',
        error?: string,
        chatId?: string | null,
      ) => {
        await store.recordMessage({
          channelId: channel.id,
          direction: 'outbound',
          externalChatId: event.chatId,
          externalSenderId: event.senderId,
          superAgentChatId: chatId ?? null,
          summary: msg.text.slice(0, 400),
          status,
          ...(error ? { error } : {}),
        });
      };

      const buildPersonalAgentOutbound = async (paRes: {
        title?: string;
        text: string;
        links: Array<{ label: string; url: string }>;
        artifacts?: ReadonlyArray<ChannelArtifactSummary>;
        actions: Array<{ id: string; chatId: string; targetId?: string; label: string; kind: string }>;
        activeWorkerChatId?: string | null;
        workerResult?: ChannelSuperAgentTurnResult;
      }): Promise<OutboundChannelMessage> => {
        const originBase = publicOrigin.replace(/\/+$/, '');
        const previewBase = (previewOrigin || publicOrigin).replace(/\/+$/, '');
        const resolvedText = originBase
          ? paRes.text.replace(
              /(^|[\s("'`\[])(\/(?:(?:motion-api|cloud-api|api)\/[^\s)"'`\]]+|(?:design-preview|share)\/[^\s)"'`\]]+))/g,
              (_, prefix: string, rel: string) => {
                const base = rel.startsWith('/design-preview/') || rel.startsWith('/share/') ? previewBase : originBase;
                return `${prefix}${base}${rel}`;
              },
            )
          : paRes.text;
        const links: OutboundLinkItem[] = paRes.links
          .map((l) => ({ label: l.label, url: absoluteUrl(l.url, publicOrigin, previewOrigin) ?? l.url }))
          .filter((l) => /^https?:\/\//i.test(l.url))
          .slice(0, 4);
        const actions = paRes.actions
          .filter((a): a is typeof a & { kind: 'approve' | 'reject' | 'deploy' } =>
            a.kind === 'approve' || a.kind === 'reject' || a.kind === 'deploy')
          .map((a) => ({
            id: a.targetId || a.chatId,
            label: a.label,
            kind: a.kind,
          }))
          .slice(0, 3);
        const mergedArtifacts: ChannelArtifactSummary[] = [
          ...(paRes.workerResult?.artifacts ?? []),
          ...(paRes.artifacts ?? []),
        ];
        const targetChatId = paRes.workerResult?.chatId ?? paRes.activeWorkerChatId ?? '';
        const media = !dryRun && mergedArtifacts.length > 0 && targetChatId
          ? await resolveMediaForReply(deps, owner, targetChatId, mergedArtifacts)
          : [];
        return {
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          title: paRes.title,
          text: resolvedText,
          links,
          ...(media.length > 0 ? { media } : {}),
          ...(actions.length > 0 ? { actions } : {}),
          contextMeta: event.contextMeta,
        };
      };

      if (dryRun) {
        const paRes = await deps.personalAgent.handleChannelTurn(owner, {
          channelId: channel.id,
          channelName: channel.name,
          platform: channel.platform,
          senderId: event.senderId,
          senderName: event.senderName,
          text: event.text,
          command: cmd,
          commandArgs: cmdArgs,
          paidGenerationPolicy: channel.config.paidGenerationPolicy,
          allowWebDeploy: channel.config.allowWebDeploy,
          requireDeployApproval: channel.config.requireDeployApproval,
          defaultModel: channel.config.defaultModel,
          waitForResult: true,
        });
        const outbound = await buildPersonalAgentOutbound(paRes);
        const replies = await emitReplies(
          channel,
          event,
          [outbound],
          true,
          adapter,
          paRes.activeWorkerChatId ?? undefined,
        );
        return {
          handled: true,
          command: paRes.command ?? cmd,
          superAgentChatId: paRes.activeWorkerChatId ?? undefined,
          replies,
        };
      }

      let trackedChatId: string | null = null;
      const assistantName = (await deps.personalAgent.getAssistantName?.(owner).catch(() => undefined)) || DEFAULT_PERSONAL_AGENT_NAME;
      const interaction = createChannelInteraction({
        channel,
        event,
        adapter,
        fetchImpl,
        dryRun: false,
        assistantName,
        onOutboundRecorded: (msg, status, error) => recordOutbound(msg, status, error, trackedChatId),
      });
      await interaction.start();

      try {
        const paRes = await deps.personalAgent.handleChannelTurn(owner, {
          channelId: channel.id,
          channelName: channel.name,
          platform: channel.platform,
          senderId: event.senderId,
          senderName: event.senderName,
          text: event.text,
          command: cmd,
          commandArgs: cmdArgs,
          paidGenerationPolicy: channel.config.paidGenerationPolicy,
          allowWebDeploy: channel.config.allowWebDeploy,
          requireDeployApproval: channel.config.requireDeployApproval,
          defaultModel: channel.config.defaultModel,
          waitForResult: false,
          onProgress: (ev) => interaction.reportProgress(ev.step, ev.note),
          onAsyncResult: async (asyncRes) => {
            trackedChatId = asyncRes.activeWorkerChatId ?? trackedChatId;
            const outbound = await buildPersonalAgentOutbound(asyncRes);
            const superseded = (chatTurnSeq.get(seqKey) ?? mySeq) > mySeq;
            const tone = asyncRes.workerResult?.state === 'failed'
              ? 'error'
              : asyncRes.workerResult?.state === 'waiting'
                ? 'approval'
                : 'done';
            await interaction.finish(outbound, { tone, superseded });
          },
        });
        trackedChatId = paRes.activeWorkerChatId ?? trackedChatId;
        const outbound = await buildPersonalAgentOutbound(paRes);
        if (paRes.dispatchedBackground) {
          await interaction.handOffBackground(outbound);
        } else {
          await interaction.finish(outbound, { tone: 'done' });
        }
        return {
          handled: true,
          command: paRes.command ?? cmd,
          superAgentChatId: paRes.activeWorkerChatId ?? undefined,
          replies: [{
            ...(outbound.title ? { title: outbound.title } : {}),
            text: outbound.text,
            ...(outbound.links && outbound.links.length > 0 ? { links: outbound.links } : {}),
            ...(outbound.media && outbound.media.length > 0 ? { mediaCount: outbound.media.length } : {}),
            ...(outbound.actions && outbound.actions.length > 0 ? { actions: outbound.actions } : {}),
          }],
        };
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : 'Something went wrong while handling your message.';
        logger?.warn('Personal Agent channel turn failed', { channelId: channel.id, error: errMsg });
        await interaction.fail(errMsg);
        return {
          handled: true,
          replies: [{ text: errMsg }],
        };
      }
    }

    if (cmd === 'help') {
      const lines = [
        'Send any message to invoke Super Agent with all MCP tools:',
        '• Create images, videos, websites, decks, and playable games',
        '• Inspect, edit, and iterate on existing projects',
        '• Deploy live HTTPS share links and invite collaborators',
        '',
        'Commands:',
        ...CHANNEL_SLASH_COMMANDS.map((c) => `${c.usage} — ${c.description}`),
      ];
      const replies = await emitReplies(channel, event, [{
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title: 'Super Agent Channel Help',
        text: lines.join('\n'),
        links: [{ label: 'Open Studio', url: `${publicOrigin.replace(/\/+$/, '')}/agent` }],
        contextMeta: event.contextMeta,
      }], dryRun, adapter);
      return { handled: true, command: 'help', replies };
    }

    if (cmd === 'status') {
      if (!existingSession) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: 'No active Super Agent session in this thread yet. Send a prompt to start!',
          contextMeta: event.contextMeta,
        }], dryRun, adapter);
        return { handled: true, command: 'status', replies };
      }
      const chat = await runner.getChat(owner, existingSession.superAgentChatId);
      const text = chat
        ? `Session state: ${chat.state}\nArtifacts: ${chat.artifacts.length}\nPending approvals: ${chat.approvals.length}`
        : 'Previous session is no longer available. Send a message or /new to start fresh.';
      const replies = await emitReplies(channel, event, [{
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title: 'Session status',
        text,
        links: chat
          ? formatArtifactsLinks(chat, publicOrigin, previewOrigin)
          : undefined,
        contextMeta: event.contextMeta,
      }], dryRun, adapter, existingSession.superAgentChatId);
      return { handled: true, command: 'status', superAgentChatId: existingSession.superAgentChatId, replies };
    }

    if (cmd === 'stop') {
      if (existingSession) {
        await runner.stopTurn(owner, existingSession.superAgentChatId).catch(() => {});
      }
      const replies = await emitReplies(channel, event, [{
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        text: existingSession ? 'Cancelled the running Super Agent task.' : 'No active task to stop.',
        contextMeta: event.contextMeta,
      }], dryRun, adapter, existingSession?.superAgentChatId);
      return { handled: true, command: 'stop', superAgentChatId: existingSession?.superAgentChatId, replies };
    }

    if (cmd === 'approve' || cmd === 'reject') {
      if (!existingSession) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: 'No pending approval in this thread.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter);
        return { handled: true, command: cmd, replies };
      }
      const current = await runner.getChat(owner, existingSession.superAgentChatId);
      const targetApproval = cmdArgs
        ? current?.approvals.find((a) => a.id === cmdArgs) ?? current?.approvals[0]
        : current?.approvals[0];
      if (!targetApproval) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: 'There are no pending approvals right now.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter, existingSession.superAgentChatId);
        return { handled: true, command: cmd, superAgentChatId: existingSession.superAgentChatId, replies };
      }
      const updated = await runner.answerApproval(owner, existingSession.superAgentChatId, targetApproval.id, cmd === 'approve');
      const msg = await formatTurnResult(owner, event, updated, dryRun);
      const replies = await emitReplies(channel, event, [msg], dryRun, adapter, updated.chatId);
      return { handled: true, command: cmd, superAgentChatId: updated.chatId, replies };
    }

    if (cmd === 'invite') {
      const code = generatePairingCode(8);
      await store.createPairing({
        channelId: channel.id,
        kind: 'collaborator_invite',
        code,
        externalSenderName: cmdArgs ? cmdArgs.slice(0, 80) : null,
        role: 'collaborator',
        expiresAt: new Date(Date.now() + PAIRING_TTL_MS).toISOString(),
      });
      const wsInfo: { consoleUrl?: string; workspaceName?: string; workspaceSlug?: string; role?: string } = collaboration
        ? await collaboration.getWorkspaceInviteInfo(owner).catch(() => ({}))
        : {};
      const lines = [
        `Bot collaborator invite code: ${code}`,
        `Ask your collaborator to send: /join ${code}`,
        'Valid for 24 hours (single use).',
      ];
      if (wsInfo.workspaceName) {
        lines.push('', `Workspace: ${wsInfo.workspaceName}`);
      }
      const links: OutboundLinkItem[] = [];
      if (wsInfo.consoleUrl && /^https?:\/\//i.test(wsInfo.consoleUrl)) {
        links.push({ label: 'Manage Team Members', url: wsInfo.consoleUrl });
      }
      if (existingSession) {
        links.push({ label: 'Open Conversation', url: `${publicOrigin.replace(/\/+$/, '')}/agent/${encodeURIComponent(existingSession.superAgentChatId)}` });
      }
      const replies = await emitReplies(channel, event, [{
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title: 'Collaborator invite',
        text: lines.join('\n'),
        links,
        contextMeta: event.contextMeta,
      }], dryRun, adapter, existingSession?.superAgentChatId);
      return { handled: true, command: 'invite', superAgentChatId: existingSession?.superAgentChatId, replies };
    }

    if (cmd === 'deploy') {
      if (!channel.config.allowWebDeploy) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: 'Web deployment from this channel is disabled in Channels.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter);
        return { handled: true, command: 'deploy', replies };
      }
      if (!deploy) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: 'Web deployment is not configured on this server.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter);
        return { handled: true, command: 'deploy', replies };
      }

      const tokens = cmdArgs.split(/\s+/).filter(Boolean);
      const subAction = tokens[0] === 'status' || tokens[0] === 'stop' ? tokens.shift()! : 'publish';
      const explicitKind = tokens[0] === 'game' || tokens[0] === 'design' || tokens[0] === 'motion'
        ? (tokens.shift() as ChannelDeployTargetKind)
        : undefined;
      const explicitProjectId = tokens[0] && tokens[0] !== existingSession?.superAgentChatId ? tokens[0] : undefined;

      const chat = existingSession ? await runner.getChat(owner, existingSession.superAgentChatId) : null;
      const target = resolveProjectTargetFromArtifacts(chat?.artifacts ?? [], explicitKind, explicitProjectId);
      if (!target) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: 'No game, website, or video project was found in this thread yet. Ask Super Agent to create one first, or pass `/deploy game <projectId>`.',
          contextMeta: event.contextMeta,
        }], dryRun, adapter, existingSession?.superAgentChatId);
        return { handled: true, command: 'deploy', replies };
      }

      const deployRes = subAction === 'status'
        ? await deploy.getPublicationStatus(owner, target)
        : subAction === 'stop'
          ? await deploy.stopPublication(owner, target)
          : await deploy.publishProject(owner, {
              ...target,
              requireApproval: channel.config.requireDeployApproval,
              channelPlatform: channel.platform,
            });

      const links: OutboundLinkItem[] = [];
      if (deployRes.url) links.push({ label: 'Open Live Link', url: deployRes.url });
      if (deployRes.approvalUrl) links.push({ label: 'Confirm Publish in Browser', url: deployRes.approvalUrl });

      const title = deployRes.status === 'published'
        ? 'Deployed live'
        : deployRes.status === 'approval_required'
          ? 'Publish approval required'
          : deployRes.status === 'stopped'
            ? 'Deployment stopped'
            : 'Deployment status';
      const text = deployRes.status === 'published'
        ? `Your ${target.targetKind} project is live!${deployRes.url ? `\n${deployRes.url}` : ''}`
        : deployRes.status === 'approval_required'
          ? `Open the confirmation link to publish this ${target.targetKind} project publicly.`
          : deployRes.message || `Status: ${deployRes.status}`;

      const cardTone: OutboundChannelMessage['cardTone'] = deployRes.status === 'published'
        ? 'done'
        : deployRes.status === 'approval_required'
          ? 'approval'
          : deployRes.status === 'stopped'
            ? 'info'
            : 'error';
      const replies = await emitReplies(channel, event, [{
        chatId: event.chatId,
        threadId: event.threadId,
        replyToMessageId: event.messageId,
        title,
        text,
        links,
        cardTone,
        forceCard: true,
        contextMeta: event.contextMeta,
      }], dryRun, adapter, existingSession?.superAgentChatId);
      return { handled: true, command: 'deploy', superAgentChatId: existingSession?.superAgentChatId, replies };
    }

    // 6. /new rotates the thread's Super Agent session (and optionally runs the prompt immediately).
    let activeChatId = existingSession?.superAgentChatId;
    let promptText = event.text.trim();
    if (cmd === 'new') {
      await store.deleteSession(channel.id, event.threadKey);
      activeChatId = undefined;
      promptText = cmdArgs.trim();
      if (!promptText) {
        const replies = await emitReplies(channel, event, [{
          chatId: event.chatId,
          threadId: event.threadId,
          replyToMessageId: event.messageId,
          text: 'Started a new Super Agent conversation. Send your next prompt!',
          contextMeta: event.contextMeta,
        }], dryRun, adapter);
        return { handled: true, command: 'new', replies };
      }
    }

    // 7. Normal turn execution through Super Agent.
    let directTrackedChatId: string | null = activeChatId ?? null;
    const directInteraction = dryRun
      ? null
      : createChannelInteraction({
          channel,
          event,
          adapter,
          fetchImpl,
          dryRun: false,
          assistantName: DEFAULT_PERSONAL_AGENT_NAME,
          onOutboundRecorded: async (msg, status, error) => {
            await store.recordMessage({
              channelId: channel.id,
              direction: 'outbound',
              externalChatId: event.chatId,
              externalSenderId: event.senderId,
              superAgentChatId: directTrackedChatId,
              summary: msg.text.slice(0, 400),
              status,
              ...(error ? { error } : {}),
            });
          },
        });
    if (directInteraction) {
      await directInteraction.start();
    }

    const uploadedAttachments: ChannelUploadedAttachment[] = [];
    if (runner.uploadAttachment && event.attachments && event.attachments.length > 0) {
      for (const att of event.attachments.slice(0, 4)) {
        try {
          let bytes = att.bytes;
          if (!bytes && att.url && /^https:\/\//i.test(att.url)) {
            const dl = await fetchImpl(att.url);
            if (dl.ok) {
              const ab = await dl.arrayBuffer();
              if (ab.byteLength <= MAX_MEDIA_BYTES) bytes = Buffer.from(ab);
            }
          }
          if (bytes) {
            const saved = await runner.uploadAttachment(owner, {
              chatId: activeChatId,
              filename: att.filename,
              mimeType: att.mimeType,
              bytes,
            });
            uploadedAttachments.push(saved);
          }
        } catch {
          // Non-fatal: continue turn even if an attachment fails to upload.
        }
      }
    }

    try {
      const result = await runner.runTurn(owner, {
        channelId: channel.id,
        chatId: activeChatId,
        title: `[${channel.name}] ${promptText.slice(0, 48)}`,
        text: promptText,
        hiddenInstructions: buildHiddenInstructions(channel),
        requestId: `ch-${channel.id.slice(0, 8)}-${event.eventId ? event.eventId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) : randomUUID().slice(0, 16)}`,
        model: channel.config.defaultModel,
        paidGenerationPolicy: channel.config.paidGenerationPolicy,
        ...(uploadedAttachments.length > 0 ? { attachments: uploadedAttachments } : {}),
        ...(directInteraction ? { onProgress: (label: string) => directInteraction.reportProgress(label) } : {}),
      });
      directTrackedChatId = result.chatId;

      await store.upsertSession({
        channelId: channel.id,
        externalThreadKey: event.threadKey,
        externalChatId: event.chatId,
        externalSenderId: event.senderId,
        externalSenderName: event.senderName ?? null,
        superAgentChatId: result.chatId,
        contextMeta: event.contextMeta ?? null,
      });

      const outbound = await formatTurnResult(owner, event, result, dryRun);
      if (directInteraction) {
        const tone = result.state === 'failed'
          ? 'error'
          : result.state === 'waiting'
            ? 'approval'
            : 'done';
        await directInteraction.finish(outbound, { tone });
        return {
          handled: true,
          superAgentChatId: result.chatId,
          replies: [{
            ...(outbound.title ? { title: outbound.title } : {}),
            text: outbound.text,
            ...(outbound.links && outbound.links.length > 0 ? { links: outbound.links } : {}),
            ...(outbound.media && outbound.media.length > 0 ? { mediaCount: outbound.media.length } : {}),
            ...(outbound.actions && outbound.actions.length > 0 ? { actions: outbound.actions } : {}),
          }],
        };
      }
      const replies = await emitReplies(channel, event, [outbound], dryRun, adapter, result.chatId);
      return {
        handled: true,
        superAgentChatId: result.chatId,
        replies,
      };
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : 'Super Agent could not finish this request.';
      if (directInteraction) {
        await directInteraction.fail(errMsg);
        return { handled: true, replies: [{ text: errMsg }] };
      }
      throw error;
    }
  }

  return {
    handleInbound,
  };
}

export type ChannelRouter = ReturnType<typeof createChannelRouter>;
