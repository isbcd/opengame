import { randomUUID } from 'node:crypto';
import type { ManagedSessionDetail, ManagedSessionSummary } from '../../shared/personal-agent.ts';
import type { PersonalAgentSessionsPort } from '../personal-agent/types.ts';
import { channelMessages } from './i18n.ts';
import { isChinesePrompt } from './interaction.ts';
import {
  formatDirectTurnResult,
  sanitizeSessionContextMeta,
  type ChannelActorAction,
  type ChannelRouterDeps,
} from './router-helpers.ts';
import type { CloudTurnJob, CloudTurnJobPort } from './turn-job-port.ts';
import type {
  ChannelDeployPort,
  ChannelDeployResult,
  ChannelOwner,
  ChannelSuperAgentRunner,
  ChannelSuperAgentTurnResult,
  ChannelTurnInboundContext,
  InboundChannelEvent,
  OutboundChannelMessage,
} from './types.ts';

type TurnJobPayload =
  | {
      kind: 'run_turn';
      owner: ChannelOwner;
      input: {
        channelId: string;
        chatId?: string;
        title: string;
        text: string;
        hiddenInstructions?: string;
        requestId: string;
        model?: string;
        paidGenerationPolicy?: 'auto' | 'ask' | 'forbid';
        inboundContext?: ChannelTurnInboundContext;
      };
    }
  | { kind: 'abort_turn'; owner: ChannelOwner; chatId: string }
  | { kind: 'answer_approval'; owner: ChannelOwner; chatId: string; approvalId: string; approved: boolean }
  | {
      kind: 'deploy_publish';
      owner: ChannelOwner;
      input: Parameters<ChannelDeployPort['publishProject']>[1];
    }
  | {
      kind: 'deploy_status';
      owner: ChannelOwner;
      input: Parameters<ChannelDeployPort['getPublicationStatus']>[1];
    }
  | {
      kind: 'deploy_stop';
      owner: ChannelOwner;
      input: Parameters<ChannelDeployPort['stopPublication']>[1];
    }
  | { kind: 'pa_list_sessions'; owner: ChannelOwner }
  | { kind: 'pa_inspect_session'; owner: ChannelOwner; chatId: string }
  | { kind: 'pa_search_sessions'; owner: ChannelOwner; query: string }
  | {
      kind: 'pa_create_and_run';
      owner: ChannelOwner;
      input: {
        title: string;
        text: string;
        hiddenInstructions?: string;
        requestId: string;
        model?: string;
        paidGenerationPolicy?: 'auto' | 'ask' | 'forbid';
        channelId?: string;
      };
    }
  | {
      kind: 'pa_send_to_session';
      owner: ChannelOwner;
      input: {
        chatId: string;
        title?: string;
        text: string;
        hiddenInstructions?: string;
        requestId: string;
        model?: string;
        paidGenerationPolicy?: 'auto' | 'ask' | 'forbid';
        channelId?: string;
      };
    }
  | { kind: 'pa_stop_session'; owner: ChannelOwner; chatId: string }
  | { kind: 'pa_answer_approval'; owner: ChannelOwner; chatId: string; approvalId: string; accepted: boolean }
  | { kind: 'pa_rename_session'; owner: ChannelOwner; chatId: string; title: string };

const SYNC_JOB_POLL_MS = 40;
const SYNC_JOB_TIMEOUT_MS = 30_000;

async function submitAndAwaitTurnJob<T>(
  turnJobs: CloudTurnJobPort,
  input: { idempotencyKey: string; workspaceId: string; channelId: string; payload: TurnJobPayload },
  timeoutMs = SYNC_JOB_TIMEOUT_MS,
): Promise<T> {
  const job = await turnJobs.submit(input);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = await turnJobs.getJob?.(job.id);
    if (current?.status === 'completed') {
      return current.result as T;
    }
    if (current?.status === 'failed') {
      throw new Error(current.error || 'Channel turn job failed');
    }
    if (current?.status === 'cancelled') {
      throw new Error('Channel turn job cancelled');
    }
    await new Promise((resolve) => setTimeout(resolve, SYNC_JOB_POLL_MS));
  }
  throw new Error(`Timed out waiting for channel turn job ${job.id}`);
}

/**
 * Worker-side adapters backed strictly by `CloudTurnJobPort` (zero CloudBridge import).
 * Direct turns enqueue asynchronously for callback delivery; deploy & Odi session tools
 * round-trip through the API turn-job consumer.
 */
export function createWorkerTurnJobBridge(
  turnJobs: CloudTurnJobPort,
  options?: { syncTimeoutMs?: number },
): {
  runner: ChannelSuperAgentRunner;
  deploy: ChannelDeployPort;
  sessions: PersonalAgentSessionsPort;
} {
  const timeoutMs = options?.syncTimeoutMs ?? SYNC_JOB_TIMEOUT_MS;

  const runner: ChannelSuperAgentRunner = {
    async runTurn(owner, input) {
      const job = await turnJobs.submit({
        idempotencyKey: input.requestId,
        workspaceId: owner.workspaceId,
        channelId: input.channelId,
        payload: {
          kind: 'run_turn',
          owner,
          input: {
            channelId: input.channelId,
            chatId: input.chatId,
            title: input.title,
            text: input.text,
            hiddenInstructions: input.hiddenInstructions,
            requestId: input.requestId,
            model: input.model,
            paidGenerationPolicy: input.paidGenerationPolicy,
            inboundContext: input.inboundContext,
          },
        } satisfies TurnJobPayload,
      });
      return {
        chatId: input.chatId ?? job.id,
        state: 'running',
        assistantText: '',
        artifacts: [],
        approvals: [],
      };
    },
    async stopTurn(owner, chatId) {
      await turnJobs.cancel(chatId);
      await turnJobs.submit({
        idempotencyKey: `abort:${chatId}:${randomUUID()}`,
        workspaceId: owner.workspaceId,
        channelId: 'control',
        payload: { kind: 'abort_turn', owner, chatId } satisfies TurnJobPayload,
      });
    },
    async answerApproval(owner, chatId, approvalId, approved) {
      return submitAndAwaitTurnJob<ChannelSuperAgentTurnResult>(
        turnJobs,
        {
          idempotencyKey: `approval:${chatId}:${approvalId}:${approved}:${randomUUID()}`,
          workspaceId: owner.workspaceId,
          channelId: 'control',
          payload: { kind: 'answer_approval', owner, chatId, approvalId, approved },
        },
        timeoutMs,
      );
    },
    async getChat(_owner, chatId) {
      const job = await turnJobs.getJob?.(chatId);
      if (!job) return null;
      return {
        chatId: job.id,
        state: job.status === 'cancelled'
          ? 'cancelled'
          : job.status === 'failed'
            ? 'failed'
            : job.status === 'completed'
              ? 'idle'
              : 'running',
        assistantText: '',
        artifacts: [],
        approvals: [],
      };
    },
  };

  const deploy: ChannelDeployPort = {
    publishProject: (owner, input) =>
      submitAndAwaitTurnJob<ChannelDeployResult>(
        turnJobs,
        {
          idempotencyKey: `deploy:pub:${owner.workspaceId}:${input.projectId}:${randomUUID()}`,
          workspaceId: owner.workspaceId,
          channelId: 'deploy',
          payload: { kind: 'deploy_publish', owner, input },
        },
        timeoutMs,
      ),
    getPublicationStatus: (owner, input) =>
      submitAndAwaitTurnJob<ChannelDeployResult>(
        turnJobs,
        {
          idempotencyKey: `deploy:status:${input.projectId}:${randomUUID()}`,
          workspaceId: owner.workspaceId,
          channelId: 'deploy',
          payload: { kind: 'deploy_status', owner, input },
        },
        timeoutMs,
      ),
    stopPublication: (owner, input) =>
      submitAndAwaitTurnJob<ChannelDeployResult>(
        turnJobs,
        {
          idempotencyKey: `deploy:stop:${input.projectId}:${randomUUID()}`,
          workspaceId: owner.workspaceId,
          channelId: 'deploy',
          payload: { kind: 'deploy_stop', owner, input },
        },
        timeoutMs,
      ),
  };

  const sessions: PersonalAgentSessionsPort = {
    listSessions: (owner) =>
      submitAndAwaitTurnJob<ManagedSessionSummary[]>(
        turnJobs,
        {
          idempotencyKey: `pa:list:${owner.workspaceId}:${randomUUID()}`,
          workspaceId: owner.workspaceId,
          channelId: 'odi',
          payload: { kind: 'pa_list_sessions', owner },
        },
        timeoutMs,
      ),
    inspectSession: (owner, chatId) =>
      submitAndAwaitTurnJob<ManagedSessionDetail | null>(
        turnJobs,
        {
          idempotencyKey: `pa:inspect:${chatId}:${randomUUID()}`,
          workspaceId: owner.workspaceId,
          channelId: 'odi',
          payload: { kind: 'pa_inspect_session', owner, chatId },
        },
        timeoutMs,
      ),
    searchSessions: (owner, query) =>
      submitAndAwaitTurnJob<ManagedSessionSummary[]>(
        turnJobs,
        {
          idempotencyKey: `pa:search:${owner.workspaceId}:${randomUUID()}`,
          workspaceId: owner.workspaceId,
          channelId: 'odi',
          payload: { kind: 'pa_search_sessions', owner, query },
        },
        timeoutMs,
      ),
    createAndRunSession: (owner, input) =>
      submitAndAwaitTurnJob<ChannelSuperAgentTurnResult>(
        turnJobs,
        {
          idempotencyKey: `pa:create:${input.requestId}`,
          workspaceId: owner.workspaceId,
          channelId: input.channelId ?? 'odi',
          payload: { kind: 'pa_create_and_run', owner, input },
        },
        timeoutMs,
      ),
    sendToSession: (owner, input) =>
      submitAndAwaitTurnJob<ChannelSuperAgentTurnResult>(
        turnJobs,
        {
          idempotencyKey: `pa:send:${input.requestId}`,
          workspaceId: owner.workspaceId,
          channelId: input.channelId ?? 'odi',
          payload: { kind: 'pa_send_to_session', owner, input },
        },
        timeoutMs,
      ),
    stopSession: async (owner, chatId) => {
      await submitAndAwaitTurnJob<boolean>(
        turnJobs,
        {
          idempotencyKey: `pa:stop:${chatId}:${randomUUID()}`,
          workspaceId: owner.workspaceId,
          channelId: 'odi',
          payload: { kind: 'pa_stop_session', owner, chatId },
        },
        timeoutMs,
      );
    },
    answerSessionApproval: (owner, chatId, approvalId, accepted) =>
      submitAndAwaitTurnJob<ChannelSuperAgentTurnResult>(
        turnJobs,
        {
          idempotencyKey: `pa:approve:${chatId}:${approvalId}:${accepted}:${randomUUID()}`,
          workspaceId: owner.workspaceId,
          channelId: 'odi',
          payload: { kind: 'pa_answer_approval', owner, chatId, approvalId, accepted },
        },
        timeoutMs,
      ),
    renameSession: (owner, chatId, title) =>
      submitAndAwaitTurnJob<boolean>(
        turnJobs,
        {
          idempotencyKey: `pa:rename:${chatId}:${randomUUID()}`,
          workspaceId: owner.workspaceId,
          channelId: 'odi',
          payload: { kind: 'pa_rename_session', owner, chatId, title },
        },
        timeoutMs,
      ),
  };

  return { runner, deploy, sessions };
}

function syntheticEventForJob(job: CloudTurnJob, ctx?: ChannelTurnInboundContext, text = ''): InboundChannelEvent {
  return {
    channelId: job.channelId,
    platform: ctx?.platform ?? 'feishu',
    eventId: job.id,
    chatId: ctx?.chatId ?? job.channelId,
    threadKey: ctx?.threadKey ?? ctx?.chatId ?? job.channelId,
    threadId: ctx?.threadId,
    messageId: ctx?.messageId,
    senderId: ctx?.senderId ?? 'worker',
    senderName: ctx?.senderName,
    chatType: ctx?.chatType ?? 'dm',
    isMentioned: true,
    text,
    contextMeta: ctx?.contextMeta,
  };
}

function requiredActionForJob(payload: TurnJobPayload): ChannelActorAction {
  switch (payload.kind) {
    case 'deploy_status':
      return 'deploy_read';
    case 'deploy_publish':
    case 'deploy_stop':
      return 'deploy_write';
    case 'pa_list_sessions':
    case 'pa_inspect_session':
    case 'pa_search_sessions':
      return 'read';
    default:
      return 'write';
  }
}

export type TurnJobConsumerDeps = {
  turnJobs: CloudTurnJobPort;
  routerDeps: ChannelRouterDeps;
  runner: ChannelSuperAgentRunner;
  deploy?: ChannelDeployPort;
  sessions: PersonalAgentSessionsPort;
  authorizeActor?: (
    owner: ChannelOwner,
    event: InboundChannelEvent,
    action: ChannelActorAction,
  ) => Promise<{ allowed: boolean; reason?: string }>;
  logger?: {
    warn: (msg: string, meta?: Record<string, unknown>) => void;
    error: (msg: string, meta?: Record<string, unknown>) => void;
  };
};

/**
 * API-side consumer handler for `og:turnjob:*` jobs produced by `worker-channels`.
 * Validates workspace authorization, executes via CloudChannelAdapters, updates
 * session pointers, completes the job, and enqueues formatted platform callbacks.
 */
export function createTurnJobConsumerHandler(deps: TurnJobConsumerDeps): (job: CloudTurnJob) => Promise<void> {
  const { turnJobs, routerDeps, runner, deploy, sessions, authorizeActor, logger } = deps;

  return async (job: CloudTurnJob) => {
    const raw = (job.payload && typeof job.payload === 'object' ? job.payload : {}) as Partial<TurnJobPayload> & {
      ownerId?: string;
      chatId?: string;
      title?: string;
      text?: string;
    };

    const payload: TurnJobPayload = raw.kind
      ? (raw as TurnJobPayload)
      : {
          kind: 'run_turn',
          owner: { workspaceId: job.workspaceId, ownerId: String(raw.ownerId ?? '') },
          input: {
            channelId: job.channelId,
            chatId: raw.chatId,
            title: raw.title ?? 'Channel turn',
            text: raw.text ?? '',
            requestId: job.idempotencyKey,
          },
        };

    const inboundCtx = payload.kind === 'run_turn' ? payload.input.inboundContext : undefined;
    const event = syntheticEventForJob(job, inboundCtx, payload.kind === 'run_turn' ? payload.input.text : '');

    if (authorizeActor) {
      const authz = await authorizeActor(payload.owner, event, requiredActionForJob(payload));
      if (!authz.allowed) {
        const reason = authz.reason ?? 'forbidden';
        await turnJobs.failJob?.(job.id, reason);
        if (payload.kind === 'run_turn' && inboundCtx) {
          const copy = channelMessages(isChinesePrompt(payload.input.text));
          const forbiddenOutbound: OutboundChannelMessage = {
            chatId: inboundCtx.chatId,
            threadId: inboundCtx.threadId,
            replyToMessageId: inboundCtx.messageId,
            text: copy.directAuthzForbidden,
            cardTone: 'error',
            contextMeta: inboundCtx.contextMeta,
          };
          await turnJobs.enqueueCallback?.({
            deliveryId: `cb-${job.id}`,
            jobId: job.id,
            channelId: job.channelId,
            payload: forbiddenOutbound,
          });
        }
        return;
      }
    }

    try {
      switch (payload.kind) {
        case 'run_turn': {
          await turnJobs.heartbeat(job.id);
          const result = await runner.runTurn(payload.owner, {
            channelId: payload.input.channelId,
            chatId: payload.input.chatId,
            title: payload.input.title,
            text: payload.input.text,
            hiddenInstructions: payload.input.hiddenInstructions,
            requestId: payload.input.requestId,
            model: payload.input.model,
            paidGenerationPolicy: payload.input.paidGenerationPolicy,
          });
          if (inboundCtx) {
            await routerDeps.store.upsertSession({
              channelId: job.channelId,
              externalThreadKey: inboundCtx.threadKey,
              externalChatId: inboundCtx.chatId,
              externalSenderId: inboundCtx.senderId,
              externalSenderName: inboundCtx.senderName ?? null,
              superAgentChatId: result.chatId,
              contextMeta: sanitizeSessionContextMeta(inboundCtx.contextMeta),
            }).catch(() => {
              // fail-open: session pointer update is non-fatal before callback enqueue.
            });
            const outbound = await formatDirectTurnResult(routerDeps, payload.owner, event, result, false);
            await turnJobs.enqueueCallback?.({
              deliveryId: `cb-${job.id}`,
              jobId: job.id,
              channelId: job.channelId,
              payload: outbound,
            });
          }
          await turnJobs.completeJob?.(job.id, result);
          return;
        }
        case 'abort_turn': {
          await runner.stopTurn(payload.owner, payload.chatId);
          await turnJobs.completeJob?.(job.id, true);
          return;
        }
        case 'answer_approval': {
          const result = await runner.answerApproval(payload.owner, payload.chatId, payload.approvalId, payload.approved);
          await turnJobs.completeJob?.(job.id, result);
          return;
        }
        case 'deploy_publish': {
          if (!deploy) throw new Error('Deploy adapter is not configured');
          const result = await deploy.publishProject(payload.owner, payload.input);
          await turnJobs.completeJob?.(job.id, result);
          return;
        }
        case 'deploy_status': {
          if (!deploy) throw new Error('Deploy adapter is not configured');
          const result = await deploy.getPublicationStatus(payload.owner, payload.input);
          await turnJobs.completeJob?.(job.id, result);
          return;
        }
        case 'deploy_stop': {
          if (!deploy) throw new Error('Deploy adapter is not configured');
          const result = await deploy.stopPublication(payload.owner, payload.input);
          await turnJobs.completeJob?.(job.id, result);
          return;
        }
        case 'pa_list_sessions': {
          const result = await sessions.listSessions(payload.owner);
          await turnJobs.completeJob?.(job.id, result);
          return;
        }
        case 'pa_inspect_session': {
          const result = await sessions.inspectSession(payload.owner, payload.chatId);
          await turnJobs.completeJob?.(job.id, result);
          return;
        }
        case 'pa_search_sessions': {
          const result = await sessions.searchSessions(payload.owner, payload.query);
          await turnJobs.completeJob?.(job.id, result);
          return;
        }
        case 'pa_create_and_run': {
          const result = await sessions.createAndRunSession(payload.owner, payload.input);
          await turnJobs.completeJob?.(job.id, result);
          return;
        }
        case 'pa_send_to_session': {
          const result = await sessions.sendToSession(payload.owner, payload.input);
          await turnJobs.completeJob?.(job.id, result);
          return;
        }
        case 'pa_stop_session': {
          await sessions.stopSession(payload.owner, payload.chatId);
          await turnJobs.completeJob?.(job.id, true);
          return;
        }
        case 'pa_answer_approval': {
          const result = await sessions.answerSessionApproval(
            payload.owner,
            payload.chatId,
            payload.approvalId,
            payload.accepted,
          );
          await turnJobs.completeJob?.(job.id, result);
          return;
        }
        case 'pa_rename_session': {
          const result = await sessions.renameSession(payload.owner, payload.chatId, payload.title);
          await turnJobs.completeJob?.(job.id, result);
          return;
        }
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      logger?.warn('Turn job execution failed', { jobId: job.id, kind: payload.kind, error: errMsg });
      await turnJobs.failJob?.(job.id, errMsg);
      if (payload.kind === 'run_turn' && inboundCtx) {
        const copy = channelMessages(isChinesePrompt(payload.input.text));
        const failOutbound: OutboundChannelMessage = {
          chatId: inboundCtx.chatId,
          threadId: inboundCtx.threadId,
          replyToMessageId: inboundCtx.messageId,
          title: copy.turnFailedTitle,
          statusLabel: copy.statusAttention,
          cardTone: 'error',
          text: errMsg || copy.turnFailedDefaultText,
          footer: copy.turnFailedFooter,
          contextMeta: inboundCtx.contextMeta,
        };
        await turnJobs.enqueueCallback?.({
          deliveryId: `cb-${job.id}`,
          jobId: job.id,
          channelId: job.channelId,
          payload: failOutbound,
        });
      }
    }
  };
}
