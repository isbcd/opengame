import type {
  ChannelBotIdentity,
  ChannelConfig,
  ChannelCredentialsInput,
  ChannelMessageRecord,
  ChannelMessageStatus,
  ChannelPairingKind,
  ChannelPairingRecord,
  ChannelPairingStatus,
  ChannelPlatform,
  ChannelSessionRecord,
  ChannelStatus,
  ChannelTestResult,
  ChannelTransport,
} from '../../shared/channels.ts';

export type ChannelOwner = {
  workspaceId: string;
  ownerId: string;
};

export type StoredChannelRecord = {
  id: string;
  workspaceId: string;
  ownerId: string;
  platform: ChannelPlatform;
  name: string;
  enabled: boolean;
  transport: ChannelTransport;
  config: ChannelConfig;
  credentialsKeyVersion: number;
  credentialsEncrypted: string;
  webhookSecretHash: string | null;
  botIdentity: ChannelBotIdentity | null;
  status: ChannelStatus;
  lastError: string | null;
  lastConnectedAt: string | null;
  lastEventAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type DecryptedChannel = StoredChannelRecord & {
  credentials: ChannelCredentialsInput;
};

export type InboundAttachment = {
  filename: string;
  mimeType: string;
  url?: string;
  bytes?: Buffer;
};

export type InboundInteractionAction = {
  kind: 'approve' | 'reject' | 'deploy';
  targetId?: string;
};

export type InboundChannelEvent = {
  channelId: string;
  platform: ChannelPlatform;
  eventId: string;
  chatId: string;
  threadKey: string;
  threadId?: string;
  messageId?: string;
  senderId: string;
  senderName?: string;
  chatType: 'dm' | 'group';
  isMentioned: boolean;
  text: string;
  attachments?: InboundAttachment[];
  contextMeta?: Record<string, unknown>;
  interactionAction?: InboundInteractionAction;
};

export type OutboundMediaItem = {
  kind: 'image' | 'video' | 'audio' | 'file';
  filename: string;
  mimeType: string;
  bytes?: Buffer;
  url?: string;
};

export type OutboundActionItem = {
  id: string;
  label: string;
  kind: 'approve' | 'reject' | 'deploy';
};

export type OutboundLinkItem = {
  label: string;
  url: string;
};

export type ChannelReactionEmoji = 'working' | 'waiting' | 'done' | 'error';

export type ChannelReactionHandle = {
  emoji: string;
  reactionId?: string;
};

export type OutboundChannelMessage = {
  chatId: string;
  threadId?: string;
  replyToMessageId?: string;
  title?: string;
  subtitle?: string;
  statusLabel?: string;
  footer?: string;
  text: string;
  cardTone?: 'working' | 'done' | 'error' | 'approval' | 'info';
  forceCard?: boolean;
  links?: OutboundLinkItem[];
  brandPortals?: OutboundLinkItem[];
  media?: OutboundMediaItem[];
  actions?: OutboundActionItem[];
  contextMeta?: Record<string, unknown>;
};

export type WebhookHttpInput = {
  method: string;
  headers: Record<string, string | undefined>;
  query: Record<string, string | undefined>;
  rawBody: string;
};

export type WebhookHttpOutput = {
  status: number;
  headers?: Record<string, string>;
  body: string;
};

export type AdapterInboundCallbacks = {
  onInbound: (event: InboundChannelEvent) => Promise<void>;
  onStatus?: (status: ChannelStatus, error?: string | null, botIdentity?: ChannelBotIdentity | null) => Promise<void>;
};

export type AdapterRuntimeOptions = {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
};

export type ActiveChannelTransport = {
  stop: () => Promise<void>;
};

export type ChannelAdapter = {
  readonly platform: ChannelPlatform;
  testConnection: (channel: DecryptedChannel, fetchImpl?: typeof fetch) => Promise<ChannelTestResult>;
  handleWebhook?: (
    channel: DecryptedChannel,
    req: WebhookHttpInput,
    callbacks: AdapterInboundCallbacks,
  ) => Promise<WebhookHttpOutput>;
  startTransport?: (
    channel: DecryptedChannel,
    callbacks: AdapterInboundCallbacks,
    options?: AdapterRuntimeOptions,
  ) => Promise<ActiveChannelTransport>;
  sendMessage: (
    channel: DecryptedChannel,
    message: OutboundChannelMessage,
    fetchImpl?: typeof fetch,
  ) => Promise<{ messageId?: string; deliveryStage?: 'provider_accepted' | 'sent' }>;
  updateMessage?: (
    channel: DecryptedChannel,
    messageId: string,
    message: OutboundChannelMessage,
    fetchImpl?: typeof fetch,
  ) => Promise<void>;
  sendTyping?: (
    channel: DecryptedChannel,
    target: { chatId: string; threadId?: string; contextMeta?: Record<string, unknown> },
    fetchImpl?: typeof fetch,
  ) => Promise<void>;
  addReaction?: (
    channel: DecryptedChannel,
    target: { chatId: string; messageId: string; threadId?: string },
    emoji: ChannelReactionEmoji,
    fetchImpl?: typeof fetch,
  ) => Promise<ChannelReactionHandle | null>;
  removeReaction?: (
    channel: DecryptedChannel,
    target: { chatId: string; messageId: string; threadId?: string },
    handle: ChannelReactionHandle,
    fetchImpl?: typeof fetch,
  ) => Promise<void>;
};

export type CreateChannelRecordInput = {
  id: string;
  workspaceId: string;
  ownerId: string;
  platform: ChannelPlatform;
  name: string;
  enabled: boolean;
  transport: ChannelTransport;
  config: ChannelConfig;
  credentials: ChannelCredentialsInput;
  webhookSecretHash: string | null;
  botIdentity: ChannelBotIdentity | null;
};

export type UpdateChannelRecordPatch = {
  name?: string;
  enabled?: boolean;
  transport?: ChannelTransport;
  config?: ChannelConfig;
  credentials?: ChannelCredentialsInput;
  webhookSecretHash?: string | null;
  botIdentity?: ChannelBotIdentity | null;
  status?: ChannelStatus;
  lastError?: string | null;
  lastConnectedAt?: string | null;
  lastEventAt?: string | null;
};

export type ChannelStorePort = {
  listByOwner: (owner: ChannelOwner) => Promise<DecryptedChannel[]>;
  getByOwner: (owner: ChannelOwner, id: string) => Promise<DecryptedChannel | null>;
  getByIdPublic: (id: string) => Promise<DecryptedChannel | null>;
  listEnabledPersistent: () => Promise<DecryptedChannel[]>;
  create: (input: CreateChannelRecordInput) => Promise<DecryptedChannel>;
  update: (owner: ChannelOwner, id: string, patch: UpdateChannelRecordPatch) => Promise<DecryptedChannel | null>;
  updateRuntimeState: (
    id: string,
    patch: { status?: ChannelStatus; lastError?: string | null; lastConnectedAt?: string | null; lastEventAt?: string | null; botIdentity?: ChannelBotIdentity | null },
  ) => Promise<void>;
  delete: (owner: ChannelOwner, id: string) => Promise<boolean>;

  getSession: (channelId: string, externalThreadKey: string) => Promise<ChannelSessionRecord | null>;
  upsertSession: (input: {
    channelId: string;
    externalThreadKey: string;
    externalChatId: string;
    externalSenderId: string;
    externalSenderName?: string | null;
    superAgentChatId: string;
    contextMeta?: Record<string, unknown> | null;
  }) => Promise<ChannelSessionRecord>;
  deleteSession: (channelId: string, externalThreadKey: string) => Promise<void>;
  listSessions: (channelId: string, limit?: number) => Promise<ChannelSessionRecord[]>;

  listPairings: (channelId: string, limit?: number) => Promise<ChannelPairingRecord[]>;
  findPendingPairingBySender: (channelId: string, externalSenderId: string) => Promise<ChannelPairingRecord | null>;
  findPairingByCode: (channelId: string, code: string) => Promise<ChannelPairingRecord | null>;
  findPairingById: (channelId: string, pairingId: string) => Promise<ChannelPairingRecord | null>;
  createPairing: (input: {
    channelId: string;
    kind: ChannelPairingKind;
    code: string;
    externalSenderId?: string | null;
    externalSenderName?: string | null;
    role?: string;
    expiresAt: string;
  }) => Promise<ChannelPairingRecord>;
  updatePairingStatus: (channelId: string, pairingId: string, status: ChannelPairingStatus) => Promise<ChannelPairingRecord | null>;

  recordMessage: (input: {
    channelId: string;
    externalEventId?: string | null;
    direction: 'inbound' | 'outbound';
    externalChatId: string;
    externalSenderId?: string | null;
    superAgentChatId?: string | null;
    summary: string;
    status: ChannelMessageStatus;
    error?: string | null;
  }) => Promise<ChannelMessageRecord>;
  listMessages: (channelId: string, limit?: number) => Promise<ChannelMessageRecord[]>;
};

export type ChannelSyncMessage = {
  channelId: string;
  action: 'reload' | 'stop';
};

export type ChannelCoordinatorPort = {
  readonly instanceId: string;
  acquireLease: (channelId: string, ttlMs?: number) => Promise<boolean>;
  renewLease: (channelId: string, ttlMs?: number) => Promise<boolean>;
  releaseLease: (channelId: string) => Promise<void>;
  claimEventDedup: (channelId: string, eventId: string, ttlSec?: number) => Promise<boolean>;
  setQrSession: (sessionId: string, payloadJson: string, ttlMs: number) => Promise<void>;
  getQrSession: (sessionId: string) => Promise<string | null>;
  deleteQrSession: (sessionId: string) => Promise<void>;
  publishSync: (msg: ChannelSyncMessage) => Promise<void>;
  subscribeSync: (handler: (msg: ChannelSyncMessage) => void) => Promise<() => Promise<void>>;
};

export type ChannelArtifactSummary = {
  id: string;
  kind: string;
  title?: string;
  projectId?: string;
  assetId?: string;
  versionId?: string;
  sessionId?: string;
  jobId?: string;
  url?: string;
  previewUrl?: string;
  downloadUrl?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  durationSec?: number;
};

export type ChannelApprovalSummary = {
  id: string;
  title: string;
  target?: string;
  estimatedCredits?: number;
};

export type ChannelSuperAgentTurnResult = {
  chatId: string;
  state: 'idle' | 'running' | 'waiting' | 'failed' | 'cancelled';
  assistantText: string;
  error?: string;
  artifacts: ChannelArtifactSummary[];
  approvals: ChannelApprovalSummary[];
};

export type ChannelUploadedAttachment = {
  id: string;
  kind: string;
  title?: string;
  subtitle?: string;
  url?: string;
  previewUrl?: string;
  filePath?: string;
  rootKey?: string;
  sizeBytes?: number;
  mimeType?: string;
  assetId?: string;
  versionId?: string;
  modality?: string;
};

export type ChannelSuperAgentRunner = {
  runTurn: (
    owner: ChannelOwner,
    input: {
      channelId: string;
      chatId?: string;
      title: string;
      text: string;
      hiddenInstructions?: string;
      requestId: string;
      model?: string;
      paidGenerationPolicy?: 'auto' | 'ask' | 'forbid';
      attachments?: ChannelUploadedAttachment[];
      onProgress?: (label: string) => Promise<void>;
    },
  ) => Promise<ChannelSuperAgentTurnResult>;
  stopTurn: (owner: ChannelOwner, chatId: string) => Promise<void>;
  answerApproval: (
    owner: ChannelOwner,
    chatId: string,
    approvalId: string,
    accepted: boolean,
  ) => Promise<ChannelSuperAgentTurnResult>;
  getChat: (owner: ChannelOwner, chatId: string) => Promise<ChannelSuperAgentTurnResult | null>;
  uploadAttachment?: (
    owner: ChannelOwner,
    input: { chatId?: string; filename: string; mimeType: string; bytes: Buffer },
  ) => Promise<ChannelUploadedAttachment>;
  readArtifactBytes?: (
    owner: ChannelOwner,
    chatId: string,
    artifact: ChannelArtifactSummary,
  ) => Promise<{ bytes: Buffer; mimeType: string; filename: string } | null>;
};

export type ChannelDeployTargetKind = 'game' | 'design' | 'motion';

export type ChannelDeployResult = {
  status: 'published' | 'stopped' | 'approval_required' | 'not_published';
  url?: string | null;
  approvalUrl?: string | null;
  message?: string;
  targetKind: ChannelDeployTargetKind;
  projectId: string;
};

export type ChannelDeployPort = {
  publishProject: (
    owner: ChannelOwner,
    input: {
      targetKind: ChannelDeployTargetKind;
      projectId: string;
      requireApproval: boolean;
      channelPlatform: ChannelPlatform;
    },
  ) => Promise<ChannelDeployResult>;
  stopPublication: (
    owner: ChannelOwner,
    input: { targetKind: ChannelDeployTargetKind; projectId: string },
  ) => Promise<ChannelDeployResult>;
  getPublicationStatus: (
    owner: ChannelOwner,
    input: { targetKind: ChannelDeployTargetKind; projectId: string },
  ) => Promise<ChannelDeployResult>;
};

export type ChannelCollaborationPort = {
  getWorkspaceInviteInfo: (owner: ChannelOwner) => Promise<{
    consoleUrl?: string;
    workspaceName?: string;
    workspaceSlug?: string;
    role?: string;
  }>;
};

export type ChannelLogger = {
  info: (msg: string, meta?: Record<string, unknown>) => void;
  warn: (msg: string, meta?: Record<string, unknown>) => void;
  error: (msg: string, meta?: Record<string, unknown>) => void;
};
