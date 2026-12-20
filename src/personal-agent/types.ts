/**
 * Internal server ports and domain types for the Personal Agent control plane.
 */
import type { ChannelPlatform } from '../../shared/channels.ts';
import type {
  ManagedSessionDetail,
  ManagedSessionSummary,
  PersonalAgentActionButton,
  PersonalAgentActivityItem,
  PersonalAgentActivityKind,
  PersonalAgentActivityStatus,
  PersonalAgentArtifactItem,
  PersonalAgentBriefFeedback,
  PersonalAgentLinkItem,
  PersonalAgentMemoryItem,
  PersonalAgentMemoryScope,
  PersonalAgentMessage,
  PersonalAgentProfile,
  PersonalAgentProfilePatchInput,
  PersonalAgentScheduleCadence,
  PersonalAgentScheduleKind,
  PersonalAgentSchedulePatchInput,
  PersonalAgentScheduleStatus,
  PersonalAgentScheduledTask,
} from '../../shared/personal-agent.ts';
import type { ChannelSuperAgentTurnResult } from '../channels/types.ts';

export type PersonalAgentOwner = {
  workspaceId: string;
  ownerId: string;
};

export type PersonalAgentBriefPreferences = {
  dismissedIds: string[];
  feedback: Record<string, 'up' | 'down'>;
};

export type PersonalAgentStorePort = {
  getProfile: (owner: PersonalAgentOwner) => Promise<PersonalAgentProfile>;
  updateProfile: (
    owner: PersonalAgentOwner,
    patch: PersonalAgentProfilePatchInput & { compactedDigest?: string | null },
  ) => Promise<PersonalAgentProfile>;
  listMessages: (owner: PersonalAgentOwner) => Promise<PersonalAgentMessage[]>;
  appendMessage: (
    owner: PersonalAgentOwner,
    message: Omit<PersonalAgentMessage, 'id' | 'createdAt'> & { id?: string; createdAt?: string },
  ) => Promise<PersonalAgentMessage>;
  toggleMessageReaction: (
    owner: PersonalAgentOwner,
    messageId: string,
    emoji: string,
    by?: 'user' | 'assistant',
  ) => Promise<PersonalAgentMessage | null>;
  listMemories: (owner: PersonalAgentOwner) => Promise<PersonalAgentMemoryItem[]>;
  upsertMemory: (
    owner: PersonalAgentOwner,
    input: {
      scope: PersonalAgentMemoryScope;
      key: string;
      content: string;
      origin?: 'auto' | 'manual';
      sourceLabel?: string;
    },
  ) => Promise<PersonalAgentMemoryItem>;
  deleteMemory: (owner: PersonalAgentOwner, idOrKey: string) => Promise<boolean>;
  listActivities: (owner: PersonalAgentOwner) => Promise<PersonalAgentActivityItem[]>;
  upsertActivity: (
    owner: PersonalAgentOwner,
    input: {
      id?: string;
      kind: PersonalAgentActivityKind;
      title: string;
      summary: string;
      status: PersonalAgentActivityStatus;
      chatId?: string;
      platform?: ChannelPlatform;
    },
  ) => Promise<PersonalAgentActivityItem>;
  listSchedules: (owner: PersonalAgentOwner) => Promise<PersonalAgentScheduledTask[]>;
  createSchedule: (
    owner: PersonalAgentOwner,
    input: {
      presetId?: string;
      title: string;
      description: string;
      prompt: string;
      kind: PersonalAgentScheduleKind;
      cadence: PersonalAgentScheduleCadence;
      scheduleLabel: string;
      status?: PersonalAgentScheduleStatus;
      targetPlatform?: ChannelPlatform;
      nextRunAt?: string | null;
    },
  ) => Promise<PersonalAgentScheduledTask>;
  updateSchedule: (
    owner: PersonalAgentOwner,
    id: string,
    patch: PersonalAgentSchedulePatchInput & {
      lastRunAt?: string;
      nextRunAt?: string | null;
      runCount?: number;
      lastWorkerChatId?: string;
      lastResultSummary?: string;
    },
  ) => Promise<PersonalAgentScheduledTask | null>;
  deleteSchedule: (owner: PersonalAgentOwner, id: string) => Promise<boolean>;
  getBriefPreferences: (owner: PersonalAgentOwner) => Promise<PersonalAgentBriefPreferences>;
  recordBriefFeedback: (
    owner: PersonalAgentOwner,
    briefId: string,
    feedback: PersonalAgentBriefFeedback,
  ) => Promise<PersonalAgentBriefPreferences>;
};

export type PersonalAgentProgressEvent = {
  step: string;
  note?: string;
  phase: 'thinking' | 'tool' | 'worker';
};

export type PersonalAgentSessionsPort = {
  listSessions: (owner: PersonalAgentOwner) => Promise<ManagedSessionSummary[]>;
  inspectSession: (owner: PersonalAgentOwner, chatId: string) => Promise<ManagedSessionDetail | null>;
  searchSessions: (owner: PersonalAgentOwner, query: string) => Promise<ManagedSessionSummary[]>;
  createAndRunSession: (
    owner: PersonalAgentOwner,
    input: {
      title: string;
      text: string;
      hiddenInstructions?: string;
      requestId: string;
      model?: string;
      paidGenerationPolicy: 'auto' | 'ask' | 'forbid';
      channelId?: string;
    },
  ) => Promise<ChannelSuperAgentTurnResult>;
  sendToSession: (
    owner: PersonalAgentOwner,
    input: {
      chatId: string;
      title?: string;
      text: string;
      hiddenInstructions?: string;
      requestId: string;
      model?: string;
      paidGenerationPolicy: 'auto' | 'ask' | 'forbid';
      channelId?: string;
    },
  ) => Promise<ChannelSuperAgentTurnResult>;
  stopSession: (owner: PersonalAgentOwner, chatId: string) => Promise<void>;
  answerSessionApproval: (
    owner: PersonalAgentOwner,
    chatId: string,
    approvalId: string,
    accepted: boolean,
  ) => Promise<ChannelSuperAgentTurnResult>;
  renameSession: (owner: PersonalAgentOwner, chatId: string, title: string) => Promise<boolean>;
  startAsyncSession?: (
    owner: PersonalAgentOwner,
    input: {
      chatId?: string;
      title: string;
      text: string;
      hiddenInstructions?: string;
      requestId: string;
      model?: string;
      paidGenerationPolicy: 'auto' | 'ask' | 'forbid';
      channelId?: string;
    },
    onSettled: (result: ChannelSuperAgentTurnResult) => Promise<void>,
    onProgress?: (event: PersonalAgentProgressEvent) => Promise<void> | void,
  ) => Promise<{ chatId: string; state: 'idle' | 'running' | 'waiting' | 'failed' | 'cancelled' }>;
};

export type PersonalAgentChannelTurnInput = {
  channelId: string;
  channelName: string;
  platform: ChannelPlatform;
  senderId: string;
  senderName?: string;
  text: string;
  command?: string;
  commandArgs?: string;
  paidGenerationPolicy: 'auto' | 'ask' | 'forbid';
  allowWebDeploy: boolean;
  requireDeployApproval: boolean;
  defaultModel?: string;
  waitForResult?: boolean;
  onProgress?: (event: PersonalAgentProgressEvent) => Promise<void> | void;
  onAsyncResult?: (result: PersonalAgentChannelTurnResult) => Promise<void> | void;
};

export type PersonalAgentChannelTurnResult = {
  title?: string;
  text: string;
  links: PersonalAgentLinkItem[];
  artifacts?: PersonalAgentArtifactItem[];
  actions: PersonalAgentActionButton[];
  activeWorkerChatId?: string | null;
  workerResult?: ChannelSuperAgentTurnResult;
  command?: string;
  dispatchedBackground?: boolean;
};

export type PersonalAgentChannelPort = {
  getAssistantName?: (owner: PersonalAgentOwner) => Promise<string>;
  handleChannelTurn: (
    owner: PersonalAgentOwner,
    input: PersonalAgentChannelTurnInput,
  ) => Promise<PersonalAgentChannelTurnResult>;
};

export type PersonalAgentBrainToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type PersonalAgentBrainToolResult = {
  ok: boolean;
  output: unknown;
};

export type PersonalAgentBrainToolExecutor = (
  name: string,
  args: Record<string, unknown>,
) => Promise<PersonalAgentBrainToolResult>;

export type PersonalAgentBrainHistoryTurn = {
  role: 'user' | 'assistant';
  text: string;
};

export type PersonalAgentBrainTurnRequest = {
  owner: PersonalAgentOwner;
  instructions: string;
  contextBlock: string;
  history: PersonalAgentBrainHistoryTurn[];
  userText: string;
  tools: readonly PersonalAgentBrainToolDef[];
  executeTool: PersonalAgentBrainToolExecutor;
  preferredModel?: string;
  signal?: AbortSignal;
};

export type PersonalAgentBrainTurnResult = {
  text: string;
  provider?: string;
  model?: string;
};

export type PersonalAgentBrainPort = {
  runTurn: (req: PersonalAgentBrainTurnRequest) => Promise<PersonalAgentBrainTurnResult | null>;
  close?: () => Promise<void> | void;
};
