/**
 * Single-threaded, cloud-native Personal Agent (Odi) runtime.
 *
 * Guarantees strict per-owner FIFO serial execution (`withOwnerTurnLock`) across
 * Web + all connected Bot Channels + async worker events so memory, focused
 * worker session state, and unified timeline history never interleave.
 *
 * Cloud-native invariants:
 * - Pure store-port persistence (PG in production, in-memory store in unit tests).
 * - Local 30s scheduler polling loop is disabled by default in cloud mode to
 *   prevent duplicate firing across horizontal replicas.
 * - Export always forces `redactSecrets=true` in cloud mode.
 * - Real 90-day archive TTL purge (`purgeExpiredArchive`) soft-deletes expired
 *   messages, repairs compaction watermarks, and writes `archive.ttl_purge` audit.
 * - AMR billing gate / direct-key guardrail `CloudError`s are rethrown immediately
 *   and never fall back to deterministic routing or Work Agent spawns.
 */
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_PERSONAL_AGENT_NAME,
  DEFAULT_STATE_MESSAGE_PAGE_SIZE,
  RECOMMENDED_SCHEDULE_PRESETS,
  computePersonalAgentMemoryLimits,
  type ManagedSessionSummary,
  type PersonalAgentActionButton,
  type PersonalAgentActivityItem,
  type PersonalAgentActivityStatus,
  type PersonalAgentArtifactItem,
  type PersonalAgentBriefFeedback,
  type PersonalAgentCompactResult,
  type PersonalAgentContextStatus,
  type PersonalAgentExportResult,
  type PersonalAgentLinkItem,
  type PersonalAgentMemoryScope,
  type PersonalAgentMessage,
  type PersonalAgentMessageReplyRef,
  type PersonalAgentMessageSource,
  type PersonalAgentProfile,
  type PersonalAgentProfilePatchInput,
  type PersonalAgentScheduleCadence,
  type PersonalAgentScheduleCreateInput,
  type PersonalAgentSchedulePatchInput,
  type PersonalAgentScheduledTask,
  type PersonalAgentSessionActionInput,
  type PersonalAgentStateSnapshot,
  type PersonalAgentToolCallSummary,
  type PersonalAgentTurnInput,
  type PersonalAgentTurnResponse,
} from '../../shared/personal-agent.ts';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import { estimateTokens } from './archive-search.ts';
import { generateProactiveBriefs } from './briefs.ts';
import {
  runOdiBrainTurn,
  type OdiArchiveContextInfo,
  type OdiBrainTurnOptions,
  type WorkerDispatchOutcome,
  type WorkerDispatchParams,
} from './brain.ts';
import {
  selectCompactionBatch,
  synthesizeCompaction,
} from './compaction.ts';
import { buildMemoryDigest } from './memory-digest.ts';
import {
  buildSessionActions,
  buildSessionLinks,
  buildWorkerHiddenInstructions,
  extractAssetArtifactsFromText,
  internalAgentPath,
  mapArtifactsForMessage,
  resolveSessionTarget,
  toolMemoryDelete,
  toolMemoryList,
  toolMemoryUpsert,
  toolRecallUnified,
  toolSessionsControl,
  toolSessionsCreateAndRun,
  toolSessionsInspect,
  toolSessionsList,
  toolSessionsRename,
  toolSessionsSearch,
  toolSessionsSend,
  toolWorkspacePublish,
  type PersonalAgentMetaToolContext,
} from './meta-tools.ts';
import {
  extractMemoriesFromMessage,
  looksLikeTaskRequest,
  type ExtractedMemoryCandidate,
} from './memory-extractor.ts';
import {
  computeNextRunAt,
  createPersonalAgentScheduler,
  formatScheduleLabel,
  type PersonalAgentScheduler,
} from './scheduler.ts';
import { redactMessageForExport, redactSensitiveSecrets, validateMessageId } from './security.ts';
import type {
  ChannelDeployPort,
  ChannelDeployTargetKind,
  ChannelSuperAgentTurnResult,
  ChannelUploadedAttachment,
  PersonalAgentBrainPort,
  PersonalAgentChannelPort,
  PersonalAgentChannelTurnInput,
  PersonalAgentChannelTurnResult,
  PersonalAgentExportOptions,
  PersonalAgentHistorySearchOptions,
  PersonalAgentOwner,
  PersonalAgentProgressEvent,
  PersonalAgentRuntimeAuditEvent,
  PersonalAgentSessionsPort,
  PersonalAgentStorePort,
} from './types.ts';

export const DEFAULT_ARCHIVE_RETENTION_DAYS = 90;

export type PersonalAgentRuntimeDeps = {
  store: PersonalAgentStorePort;
  sessions: PersonalAgentSessionsPort;
  deploy?: ChannelDeployPort;
  publicOrigin: string;
  brain?: PersonalAgentBrainPort;
  /** Defaults to `true` (cloud-native). Forces export redaction and disables the local 30s scheduler loop. */
  cloudMode?: boolean;
  /** Defaults to `!cloudMode`. Explicitly disabled in cloud mode to prevent multi-replica duplicate runs. */
  schedulerSupported?: boolean;
  /** Default archive retention window in days for `purgeExpiredArchive` (defaults to 90). */
  archiveRetentionDays?: number;
};

export type PersonalAgentStateLocaleOption = {
  locale?: string;
};

function ownerKey(owner: PersonalAgentOwner): string {
  return `${owner.workspaceId}::${owner.ownerId}`;
}

function isFatalBrainError(err: unknown): boolean {
  if (!isCloudError(err)) return false;
  if (err.details?.billingGate === 'amr_preflight') return true;
  if (err.details?.guardrail === 'cloud_llm_direct_key_forbidden') return true;
  return (
    err.code === 'QUOTA_EXCEEDED'
    || err.code === 'FORBIDDEN'
    || err.code === 'RATE_LIMITED'
    || err.code === 'SERVICE_UNAVAILABLE'
  );
}

function formatSessionLine(s: ManagedSessionSummary, index: number, activeId: string | null): string {
  const activeMark = s.chatId === activeId ? ' (focused)' : '';
  const badges: string[] = [s.state];
  if (s.artifactCount > 0) badges.push(`${s.artifactCount} artifact${s.artifactCount === 1 ? '' : 's'}`);
  if (s.pendingApprovalCount > 0) badges.push(`${s.pendingApprovalCount} approval pending`);
  return `#${index + 1} ${s.title}${activeMark} — ${badges.join(' · ')} [${s.chatId.slice(0, 8)}]`;
}

function parseSlash(text: string): { command: string; args: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = /^\/([a-zA-Z][a-zA-Z0-9_-]{0,31})(?:@[a-zA-Z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  return { command: match[1]!.toLowerCase(), args: (match[2] ?? '').trim() };
}

function parseMemoryInput(raw: string): { scope: PersonalAgentMemoryScope; key: string; content: string } | null {
  let body = raw.trim();
  if (!body) return null;
  let scope: PersonalAgentMemoryScope = 'user_profile';
  if (/^(working|note|working_memory)\s*:\s*/i.test(body)) {
    scope = 'working_memory';
    body = body.replace(/^(working|note|working_memory)\s*:\s*/i, '').trim();
  } else if (/^(profile|user_profile)\s*:\s*/i.test(body)) {
    scope = 'user_profile';
    body = body.replace(/^(profile|user_profile)\s*:\s*/i, '').trim();
  }
  const eqIdx = body.indexOf('=');
  if (eqIdx > 0 && eqIdx < 60) {
    const key = body.slice(0, eqIdx).trim();
    const content = body.slice(eqIdx + 1).trim();
    if (key && content) return { scope, key, content };
  }
  const slug = `note_${Date.now().toString(36).slice(-4)}`;
  return { scope, key: slug, content: body };
}

type DetectedIntent =
  | { kind: 'help' }
  | { kind: 'sessions_list' }
  | { kind: 'sessions_inspect'; target?: string }
  | { kind: 'sessions_search'; query: string }
  | { kind: 'sessions_use'; target: string; prompt?: string }
  | { kind: 'sessions_rename'; target: string; title: string }
  | { kind: 'sessions_approve'; target?: string; approvalId?: string }
  | { kind: 'sessions_reject'; target?: string; approvalId?: string }
  | { kind: 'sessions_stop'; target?: string }
  | { kind: 'deploy'; target?: string; targetKind?: ChannelDeployTargetKind }
  | { kind: 'memory_list' }
  | { kind: 'memory_upsert'; scope: PersonalAgentMemoryScope; key: string; content: string }
  | { kind: 'memory_delete'; idOrKey: string }
  | { kind: 'compact'; focus?: string }
  | { kind: 'history_search'; query: string; platform?: string }
  | { kind: 'schedule_create'; title: string; prompt: string; cadence: PersonalAgentScheduleCadence }
  | { kind: 'persona_update'; persona: string }
  | { kind: 'new_task'; prompt?: string }
  | { kind: 'continue_active'; prompt: string }
  | { kind: 'clarify_task'; prompt: string }
  | { kind: 'casual_chat'; text: string }
  | { kind: 'run_task'; prompt: string };

const BRAINSTORM_OR_HOLD_RE = /(先别(做|生图|生成|建|写|动)|不用(生图|生成|做)|只聊|先聊聊|聊聊(进度|想法|方向|创意)?|顺便聊聊|想(几个|三个|一些).*(方向|创意|点子|方案)|don'?t\s+(build|generate|create|make)\s+yet|do\s+not\s+(build|generate|create|make)\s+yet|brainstorm\b|just\s+(ideas|chat|discuss)\b)/i;
const FOLLOWUP_EDIT_RE = /^(?:把|将|改成|改为|修改|调整|换成|替换|加上|增加|去掉|删掉|放大|缩小|优化一下|润色一下|change\b|modify\b|update\b|adjust\b|replace\b|make\s+(?:it|the)\b|tweak\b|fix\b|add\s+(?:a|an|the|more)\b|remove\s+(?:the)\b)/i;
const UNDERSPECIFIED_ZERO_BACKBONE_RE = /^(?:(?:帮我|请)?(?:做个?|做一个|搞个?|建个?|生成个?|来个?)\s*(?:关于\S{1,8}的)?(?:东西|项目|作品)|something\s+about\s+\S+|(?:帮我|请)?(?:做个?|做一个|建个?)\s*(?:赛博朋克|古风|科幻|二次元|极简)?\s*(?:游戏|网站|网页|视频|应用|app)|(?:make|build|create)\s+(?:a|an)\s+(?:cyberpunk\s+|sci-fi\s+|minimal\s+)?(?:game|site|website|app|video))[!！.。?？\s]*$/i;

function detectIntent(
  text: string,
  explicitCmd?: string,
  explicitArgs?: string,
  context?: { hasActiveSession?: boolean; hasAttachments?: boolean; replyToWorker?: boolean },
): DetectedIntent {
  const trimmed = text.trim();
  const parsed = explicitCmd ? { command: explicitCmd.toLowerCase(), args: (explicitArgs ?? '').trim() } : parseSlash(trimmed);

  if (parsed) {
    const { command, args } = parsed;
    if (command === 'help') return { kind: 'help' };
    if (command === 'sessions' || command === 'tasks' || command === 'status') return { kind: 'sessions_list' };
    if (command === 'inspect') return { kind: 'sessions_inspect', target: args || undefined };
    if (command === 'find' || command === 'search') return { kind: 'sessions_search', query: args };
    if (command === 'use' || command === 'focus') {
      const m = /^(\S+)(?:\s+([\s\S]+))?$/.exec(args);
      if (m) return { kind: 'sessions_use', target: m[1]!, prompt: m[2]?.trim() || undefined };
      return { kind: 'sessions_list' };
    }
    if (command === 'rename') {
      const m = /^(\S+)\s+([\s\S]+)$/.exec(args);
      if (m) return { kind: 'sessions_rename', target: m[1]!, title: m[2]!.trim() };
      return { kind: 'sessions_list' };
    }
    if (command === 'approve') {
      const tokens = args.split(/\s+/).filter(Boolean);
      return { kind: 'sessions_approve', target: tokens[0], approvalId: tokens[1] };
    }
    if (command === 'reject') {
      const tokens = args.split(/\s+/).filter(Boolean);
      return { kind: 'sessions_reject', target: tokens[0], approvalId: tokens[1] };
    }
    if (command === 'stop') return { kind: 'sessions_stop', target: args || undefined };
    if (command === 'deploy' || command === 'publish') {
      const tokens = args.split(/\s+/).filter(Boolean);
      let targetKind: ChannelDeployTargetKind | undefined;
      if (tokens[0] === 'game' || tokens[0] === 'design' || tokens[0] === 'motion') {
        targetKind = tokens.shift() as ChannelDeployTargetKind;
      }
      return { kind: 'deploy', targetKind, target: tokens[0] };
    }
    if (command === 'memory' || command === 'memories') return { kind: 'memory_list' };
    if (command === 'remember') {
      const parsedMem = parseMemoryInput(args);
      if (parsedMem) return { kind: 'memory_upsert', ...parsedMem };
      return { kind: 'memory_list' };
    }
    if (command === 'forget') return { kind: 'memory_delete', idOrKey: args };
    if (command === 'compact') return { kind: 'compact', focus: args || undefined };
    if (command === 'recall' || command === 'history') return { kind: 'history_search', query: args };
    if (command === 'schedule' || command === 'followup' || command === 'routine') {
      const m = /^(once|hourly|daily|weekly)\s+([\s\S]+)$/i.exec(args);
      const cadence: PersonalAgentScheduleCadence = m ? (m[1]!.toLowerCase() as PersonalAgentScheduleCadence) : 'daily';
      const body = (m ? m[2]! : args).trim();
      if (body) {
        return { kind: 'schedule_create', title: body.slice(0, 60), prompt: body, cadence };
      }
      return { kind: 'sessions_list' };
    }
    if (command === 'persona') {
      if (args) return { kind: 'persona_update', persona: args };
      return { kind: 'help' };
    }
    if (command === 'new') return { kind: 'new_task', prompt: args || undefined };
  }

  const lower = trimmed.toLowerCase();

  const schedZh = /^(?:每天|每日)(?:早上|晚上|帮我|提醒我)?\s*(.+)$/.exec(trimmed);
  if (schedZh && schedZh[1]?.trim()) {
    const body = schedZh[1].trim();
    return { kind: 'schedule_create', title: body.slice(0, 60), prompt: body, cadence: 'daily' };
  }
  const schedWeekZh = /^(?:每周|每星期)(?:帮我|提醒我)?\s*(.+)$/.exec(trimmed);
  if (schedWeekZh && schedWeekZh[1]?.trim()) {
    const body = schedWeekZh[1].trim();
    return { kind: 'schedule_create', title: body.slice(0, 60), prompt: body, cadence: 'weekly' };
  }
  const schedHourZh = /^每小时(?:帮我|提醒我)?\s*(.+)$/.exec(trimmed);
  if (schedHourZh && schedHourZh[1]?.trim()) {
    const body = schedHourZh[1].trim();
    return { kind: 'schedule_create', title: body.slice(0, 60), prompt: body, cadence: 'hourly' };
  }
  const schedTaskZh = /^(?:定时任务|定期跟进)[：:\s]+(.+)$/.exec(trimmed);
  if (schedTaskZh && schedTaskZh[1]?.trim()) {
    const body = schedTaskZh[1].trim();
    return { kind: 'schedule_create', title: body.slice(0, 60), prompt: body, cadence: 'daily' };
  }
  const schedEn = /^(?:every\s+(day|week|hour)|schedule\s+(daily|weekly|hourly|once))(?:\s+(?:remind me to|to|check))?\s+(.+)$/i.exec(trimmed);
  if (schedEn && schedEn[3]?.trim()) {
    const rawCadence = (schedEn[1] || schedEn[2] || 'daily').toLowerCase();
    const cadence: PersonalAgentScheduleCadence =
      rawCadence === 'week' || rawCadence === 'weekly'
        ? 'weekly'
        : rawCadence === 'hour' || rawCadence === 'hourly'
          ? 'hourly'
          : rawCadence === 'once'
            ? 'once'
            : 'daily';
    const body = schedEn[3].trim();
    return { kind: 'schedule_create', title: body.slice(0, 60), prompt: body, cadence };
  }

  if (
    /^(list|show|view)\s+(all\s+|my\s+)?(sessions|tasks|conversations)\b/.test(lower)
    || /^(有哪些会话|我的会话|查看会话列表|我的任务|有哪些任务|任务进度|查看任务)/.test(trimmed)
  ) {
    return { kind: 'sessions_list' };
  }

  const inspectZh = /^查看会话\s+(.+)$/.exec(trimmed);
  if (inspectZh) return { kind: 'sessions_inspect', target: inspectZh[1]!.trim() };
  const inspectEn = /^inspect\s+(?:session\s+)?(\S+)$/i.exec(trimmed);
  if (inspectEn) return { kind: 'sessions_inspect', target: inspectEn[1]!.trim() };

  const searchZh = /^(?:搜索会话|找一下|查找会话)\s+(.+)$/.exec(trimmed);
  if (searchZh) return { kind: 'sessions_search', query: searchZh[1]!.trim() };
  const searchEn = /^(?:search|find)\s+sessions?\s+(.+)$/i.exec(trimmed);
  if (searchEn) return { kind: 'sessions_search', query: searchEn[1]!.trim() };

  const useZh = /^继续会话\s+(\S+)(?:\s+([\s\S]+))?$/.exec(trimmed);
  if (useZh) return { kind: 'sessions_use', target: useZh[1]!, prompt: useZh[2]?.trim() || undefined };

  if (/^(同意审批|批准|同意执行)$/.test(trimmed)) return { kind: 'sessions_approve' };
  if (/^(拒绝审批|拒绝执行)$/.test(trimmed)) return { kind: 'sessions_reject' };
  if (/^(停止任务|取消任务|停止当前任务)$/.test(trimmed)) return { kind: 'sessions_stop' };
  if (/^(部署上线|发布上线|上线发布|publish live)$/i.test(trimmed)) return { kind: 'deploy' };

  if (/^(查看记忆|我的记忆|记住了什么)$/.test(trimmed)) return { kind: 'memory_list' };
  const remZh = /^记住[：:]?\s*([\s\S]+)$/.exec(trimmed);
  if (remZh) {
    const parsedMem = parseMemoryInput(remZh[1]!);
    if (parsedMem) return { kind: 'memory_upsert', ...parsedMem };
  }
  const forgetZh = /^(?:忘掉|忘记|删除记忆)\s+(.+)$/.exec(trimmed);
  if (forgetZh) return { kind: 'memory_delete', idOrKey: forgetZh[1]!.trim() };

  if (/^(?:压缩上下文|整理上下文|总结上下文|compact\s+context|compact\s+history)$/i.test(trimmed)) {
    return { kind: 'compact' };
  }
  const extractPlatformHint = (raw: string): string | undefined => {
    const lowerRaw = raw.toLowerCase();
    if (/飞书|lark|feishu/.test(lowerRaw)) return 'feishu';
    if (/微信|wechat/.test(lowerRaw)) return 'wechat';
    if (/discord/.test(lowerRaw)) return 'discord';
    if (/\bqq\b/.test(lowerRaw)) return 'qq';
    if (/telegram|\btg\b/.test(lowerRaw)) return 'telegram';
    if (/slack/.test(lowerRaw)) return 'slack';
    return undefined;
  };
  const extractCleanRecallQuery = (raw: string): string => raw
    .replace(/(?:之前|以前|上周|昨天|前几天|刚才|历史记录|历史消息|历史|会话和|会话|对话|消息|聊过什么|说过什么|讨论过什么|关于|的|在飞书上?|在微信上?|在\s*(?:discord|slack|telegram|qq|feishu|lark|wechat)\s*上?)/gi, ' ')
    .replace(/[？?！!。,.，]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const recallZh = /^(?:回忆一下|回想一下|搜索历史|查一下历史|查找历史|帮我?查(?:一下)?.*(?:历史|会话|聊过|讨论过)|找一下.*(?:之前|历史|会话))\s*(.*)$/.exec(trimmed);
  if (recallZh) {
    const tail = (recallZh[1] || trimmed).trim();
    const platform = extractPlatformHint(trimmed);
    const cleaned = extractCleanRecallQuery(tail);
    return { kind: 'history_search', query: cleaned || (platform ? '' : tail), platform };
  }
  const recallEn = /^(?:what did we (?:discuss|talk about|decide|build)(?:\s+about)?|find (?:past|earlier|archived) (?:messages|history|sessions)(?:\s+about)?|recall)\s+(.+)$/i.exec(trimmed);
  if (recallEn?.[1]?.trim()) {
    const platform = extractPlatformHint(recallEn[1]);
    return { kind: 'history_search', query: recallEn[1].replace(/[?.!]+$/g, '').trim(), platform };
  }

  if (/^(继续|接着|continue\b|follow\s*up\b)/i.test(trimmed)) {
    return { kind: 'continue_active', prompt: trimmed };
  }

  const greeting = trimmed.replace(/^(?:odi(?![a-z])|欧滴|欧弟)[，,！!。.?？\s]*/i, '');
  if (
    !greeting
    || /^(hi|hello|hey|good morning|good afternoon|good evening|thanks|thank you|ok|okay|got it|cool|nice|what can you do|who are you)\b[!.?？\s]*$/i.test(greeting)
    || /^(你好|嗨|哈喽|在吗|早上好|下午好|晚上好|谢谢|多谢|好的|收到|明白|不错|你能做什么|你会做什么|你是谁)[！!。.?？\s]*$/.test(greeting)
    || /^(?:hi|hello|hey|你好|嗨|哈喽)[，,\s]*(?:odi|欧滴|欧弟)[！!。.?？\s]*$/i.test(trimmed)
  ) {
    return { kind: 'casual_chat', text: trimmed };
  }

  const hasBuildVerb = /(生成|制作|创建|画|写|做一个|做个|帮我做|帮我建|帮我写|帮我画|设计|渲染|build\b|create\b|make\b|generate\b|design\b|render\b|write\b|deploy\b|publish\b)/i.test(trimmed);
  if (BRAINSTORM_OR_HOLD_RE.test(trimmed)) {
    return { kind: 'casual_chat', text: trimmed };
  }
  if (!hasBuildVerb) {
    const isZhMetaQuestion = /(你|您|odi|欧滴|欧弟|iris).*(是不是|能不能|可以|支持|怎么).*(多(个|条)?任务|并行|同时|异步|后台|记忆|渠道|功能|怎么用|干什么|做什么)/i.test(trimmed)
      || /(可以|能)(同时|并行).*(任务|执行|运行)/.test(trimmed);
    const isEnMetaQuestion = /\b(can you|do you|are you able to)\s+(run|handle|do|execute)\s+(multiple|parallel|concurrent|background)\s+tasks?\b/i.test(trimmed)
      || /\bhow do (i|you)\s+(use|work|connect)\b/i.test(trimmed);
    if (isZhMetaQuestion || isEnMetaQuestion) {
      return { kind: 'casual_chat', text: trimmed };
    }
  }

  if (context?.hasActiveSession && (context.replyToWorker || FOLLOWUP_EDIT_RE.test(trimmed))) {
    return { kind: 'continue_active', prompt: trimmed };
  }

  if (!hasBuildVerb && !context?.hasAttachments) {
    return { kind: 'casual_chat', text: trimmed };
  }
  if (/[?？]\s*$/.test(trimmed) && !/^(请|麻烦|能不能|可以)?(帮我)?(生成|制作|创建|做|画|写|设计|build|create|make|generate|design)\b/i.test(trimmed)) {
    return { kind: 'casual_chat', text: trimmed };
  }

  if (!context?.hasAttachments && UNDERSPECIFIED_ZERO_BACKBONE_RE.test(trimmed)) {
    return { kind: 'clarify_task', prompt: trimmed };
  }

  return { kind: 'run_task', prompt: trimmed };
}

export function createPersonalAgentRuntime(deps: PersonalAgentRuntimeDeps) {
  const cloudMode = deps.cloudMode ?? true;
  const schedulerSupported = deps.schedulerSupported ?? !cloudMode;
  const defaultRetentionDays = Math.max(1, Math.floor(deps.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS));

  const ownerLocks = new Map<string, Promise<unknown>>();
  const autoCompactingOwners = new Map<string, Promise<void>>();

  function withOwnerTurnLock<T>(owner: PersonalAgentOwner, fn: () => Promise<T>): Promise<T> {
    const key = ownerKey(owner);
    const previous = ownerLocks.get(key) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.catch((err) => {
      // Keep the lock chain settled for subsequent callers; the caller receives the rejection from `run`.
      void err;
    });
    ownerLocks.set(key, tail);
    return run.finally(() => {
      if (ownerLocks.get(key) === tail) {
        ownerLocks.delete(key);
      }
    });
  }

  function ctxFor(owner: PersonalAgentOwner): PersonalAgentMetaToolContext {
    return {
      owner,
      store: deps.store,
      sessions: deps.sessions,
      deploy: deps.deploy,
      publicOrigin: deps.publicOrigin,
    };
  }

  async function appendAuditBestEffort(
    owner: PersonalAgentOwner,
    entry: Omit<PersonalAgentRuntimeAuditEvent, 'id' | 'createdAt'>,
  ): Promise<PersonalAgentRuntimeAuditEvent | null> {
    try {
      return await deps.store.appendAuditLog(owner, entry);
    } catch (err) {
      console.warn('[personal-agent] Best-effort audit write failed:', err instanceof Error ? err.message : err);
      return null;
    }
  }

  function mapStartedStateToActivityStatus(state?: string): PersonalAgentActivityStatus {
    if (!state || state === 'running') return 'in_progress';
    if (state === 'waiting') return 'waiting';
    if (state === 'failed') return 'failed';
    return 'completed';
  }

  function needsReconciliation(
    profile: PersonalAgentProfile,
    sessions: readonly ManagedSessionSummary[],
    activities: readonly PersonalAgentActivityItem[],
  ): boolean {
    const sessionById = new Map(sessions.map((s) => [s.chatId, s]));
    if (profile.activeWorkerChatId && !sessionById.has(profile.activeWorkerChatId)) return true;
    for (const act of activities) {
      if (!act.chatId) continue;
      if (act.status !== 'in_progress' && act.status !== 'waiting') continue;
      const session = sessionById.get(act.chatId);
      if (!session) return true;
      if (act.status === 'in_progress' && session.state !== 'running') return true;
      if (act.status === 'waiting' && session.state !== 'waiting' && session.pendingApprovalCount === 0) return true;
      if (act.status === 'in_progress' && session.state === 'running' && session.title && session.title !== act.title) return true;
    }
    return false;
  }

  async function reconcileWorkerStateLocked(
    owner: PersonalAgentOwner,
    initialSessions: readonly ManagedSessionSummary[],
  ): Promise<{
    profile: PersonalAgentProfile;
    messages: PersonalAgentMessage[];
    activities: PersonalAgentActivityItem[];
  }> {
    const [latestProfile, latestMessages, latestActivities] = await Promise.all([
      deps.store.getProfile(owner),
      deps.store.listMessages(owner),
      deps.store.listActivities(owner),
    ]);
    const sessionById = new Map(initialSessions.map((s) => [s.chatId, s]));
    let profileChanged = false;
    let activitiesChanged = false;
    let messagesChanged = false;

    if (latestProfile.activeWorkerChatId && !sessionById.has(latestProfile.activeWorkerChatId)) {
      await deps.store.updateProfile(owner, { activeWorkerChatId: null });
      profileChanged = true;
    }

    for (const act of latestActivities) {
      if (!act.chatId) continue;
      if (act.status !== 'in_progress' && act.status !== 'waiting') continue;
      const session = sessionById.get(act.chatId);
      if (!session) {
        await deps.store.upsertActivity(owner, {
          id: act.id,
          kind: act.kind,
          title: act.title,
          summary: 'Session removed.',
          status: 'completed',
          chatId: act.chatId,
          platform: act.platform,
        });
        activitiesChanged = true;
        continue;
      }

      if (act.status === 'in_progress' && session.state !== 'running') {
        const realStatus: PersonalAgentActivityStatus = session.state === 'waiting' || session.pendingApprovalCount > 0
          ? 'waiting'
          : session.state === 'failed'
            ? 'failed'
            : 'completed';
        const detail = await deps.sessions.inspectSession(owner, act.chatId).catch((err) => {
          console.warn('[personal-agent] Failed to inspect session during reconciliation:', err instanceof Error ? err.message : err);
          return null;
        });
        const title = session.title || detail?.title || act.title;
        const summary = detail?.digest?.trim()
          || session.previewText?.trim()
          || `Finished (${session.state}).`;
        await deps.store.upsertActivity(owner, {
          id: act.id,
          kind: act.kind,
          title,
          summary,
          status: realStatus,
          chatId: act.chatId,
          platform: act.platform,
        });
        activitiesChanged = true;

        const actCreatedMs = Date.parse(act.createdAt);
        const hasEvent = latestMessages.some((m) =>
          m.role === 'event'
          && m.source.workerChatId === act.chatId
          && (Number.isNaN(actCreatedMs) || Date.parse(m.createdAt) >= actCreatedMs - 1000),
        );
        if (!hasEvent) {
          const hasDeployable = Boolean(
            detail?.latestProjectKind && detail?.latestProjectId,
          ) || Boolean(session.latestProjectKind && session.latestProjectId);
          await deps.store.appendMessage(owner, {
            role: 'event',
            title: realStatus === 'waiting'
              ? `Approval needed: ${title}`
              : realStatus === 'failed'
                ? `Task issue: ${title}`
                : `Finished: ${title}`,
            text: summary,
            source: { kind: 'worker', workerChatId: act.chatId },
            links: buildSessionLinks(act.chatId, deps.publicOrigin, mapArtifactsForMessage(detail?.artifacts, summary)),
            artifacts: mapArtifactsForMessage(detail?.artifacts, summary),
            actions: buildSessionActions(act.chatId, session.state, detail?.approvals ?? [], hasDeployable),
            activeWorkerChatId: act.chatId,
          });
          messagesChanged = true;
        }
        continue;
      }

      if (act.status === 'waiting' && session.state !== 'waiting' && session.pendingApprovalCount === 0) {
        const realStatus: PersonalAgentActivityStatus = session.state === 'running'
          ? 'in_progress'
          : session.state === 'failed'
            ? 'failed'
            : 'completed';
        const title = session.title || act.title;
        const summary = session.previewText?.trim() || (realStatus === 'in_progress' ? 'Running in background…' : `Finished (${session.state}).`);
        await deps.store.upsertActivity(owner, {
          id: act.id,
          kind: act.kind,
          title,
          summary,
          status: realStatus,
          chatId: act.chatId,
          platform: act.platform,
        });
        activitiesChanged = true;
        continue;
      }

      if (act.status === 'in_progress' && session.state === 'running' && session.title && session.title !== act.title) {
        await deps.store.upsertActivity(owner, {
          id: act.id,
          kind: act.kind,
          title: session.title,
          summary: act.summary,
          status: 'in_progress',
          chatId: act.chatId,
          platform: act.platform,
        });
        activitiesChanged = true;
      }
    }

    return {
      profile: profileChanged ? await deps.store.getProfile(owner) : latestProfile,
      messages: messagesChanged ? await deps.store.listMessages(owner) : latestMessages,
      activities: activitiesChanged ? await deps.store.listActivities(owner) : latestActivities,
    };
  }

  async function buildState(
    owner: PersonalAgentOwner,
    options?: { locked?: boolean; locale?: string },
  ): Promise<PersonalAgentStateSnapshot> {
    let [profile, page, counts, compactions, memories, sessions, activities, schedules, briefPrefs] = await Promise.all([
      deps.store.getProfile(owner),
      deps.store.listMessagesPage(owner, { limit: DEFAULT_STATE_MESSAGE_PAGE_SIZE }),
      deps.store.countMessages(owner),
      deps.store.listCompactions(owner),
      deps.store.listMemories(owner),
      deps.sessions.listSessions(owner),
      deps.store.listActivities(owner),
      deps.store.listSchedules(owner),
      deps.store.getBriefPreferences(owner),
    ]);
    let messages = page.messages;
    if (needsReconciliation(profile, sessions, activities)) {
      const reconciled = options?.locked
        ? await reconcileWorkerStateLocked(owner, sessions)
        : await withOwnerTurnLock(owner, () => reconcileWorkerStateLocked(owner, sessions));
      profile = reconciled.profile;
      activities = reconciled.activities;
      const refreshedPage = await deps.store.listMessagesPage(owner, { limit: DEFAULT_STATE_MESSAGE_PAGE_SIZE });
      page = refreshedPage;
      messages = refreshedPage.messages;
      counts = await deps.store.countMessages(owner);
    }
    const { compactedCount, uncompacted } = await deps.store.listUncompactedMessages(
      owner,
      profile.compactedThroughMessageId,
      200,
    );
    const activeChars = (profile.compactedDigest ?? '')
      + '\n'
      + uncompacted.slice(-28).map((m) => m.text).join('\n')
      + '\n'
      + memories.map((m) => `${m.key}:${m.content}`).join('\n');
    const contextStatus: PersonalAgentContextStatus = {
      totalMessages: counts.total,
      archivedMessages: counts.archived,
      activeWindowMessages: messages.length,
      uncompactedMessages: uncompacted.length,
      compactedThroughMessageId: profile.compactedThroughMessageId ?? null,
      compactedMessageCount: Math.max(profile.compactedMessageCount ?? 0, compactedCount),
      compactionCount: profile.compactionCount ?? compactions.length,
      lastCompactedAt: profile.lastCompactedAt ?? compactions.at(-1)?.createdAt ?? null,
      hasMoreOlderMessages: page.hasMore,
      estimatedActiveTokens: estimateTokens(activeChars),
      latestCompaction: compactions.at(-1) ?? null,
    };
    const hasChineseContext = messages.some((m) => m.role === 'user' && /[\u4e00-\u9fff]/.test(m.text));
    const briefs = generateProactiveBriefs({
      sessions,
      memories,
      schedules,
      dismissedIds: briefPrefs.dismissedIds,
      feedbackMap: briefPrefs.feedback,
      locale: options?.locale,
      hasChineseContext,
    });
    const memoryDigest = buildMemoryDigest(memories, sessions, profile, {
      locale: options?.locale,
      hasChineseContext,
    });
    const workspaceSummary = {
      activeSessions: sessions.length,
      runningSessions: sessions.filter((s) => s.state === 'running').length,
      totalArtifacts: sessions.reduce((sum, s) => sum + s.artifactCount, 0),
      pendingApprovals: sessions.reduce((sum, s) => sum + s.pendingApprovalCount, 0),
      activeSchedules: schedules.filter((s) => s.status === 'active').length,
      unreadProactiveCount: messages.filter((m) => m.proactive).length,
    };
    return {
      profile,
      messages,
      memories,
      sessions,
      activities,
      schedules,
      briefs,
      memoryDigest,
      workspaceSummary,
      limits: computePersonalAgentMemoryLimits(memories),
      contextStatus,
    };
  }

  async function buildArchiveContextInfo(
    owner: PersonalAgentOwner,
    profile: PersonalAgentProfile,
    uncompactedCount: number,
    compactedCount: number,
  ): Promise<OdiArchiveContextInfo> {
    const [counts, compactions] = await Promise.all([
      deps.store.countMessages(owner),
      deps.store.listCompactions(owner),
    ]);
    return {
      totalMessages: counts.total,
      archivedMessages: counts.archived,
      compactedCount: Math.max(profile.compactedMessageCount ?? 0, compactedCount),
      compactionChapters: compactions.length,
      uncompactedCount,
      lastCompactedAt: profile.lastCompactedAt ?? compactions.at(-1)?.createdAt ?? null,
    };
  }

  async function commitCompactionLocked(params: {
    owner: PersonalAgentOwner;
    expectedWatermark: string | null;
    batch: readonly PersonalAgentMessage[];
    synthesized: Awaited<ReturnType<typeof synthesizeCompaction>>;
    trigger: 'auto' | 'manual';
    focus?: string;
    sourceLabel?: string;
  }) {
    const { owner, expectedWatermark, batch, synthesized, trigger, focus, sourceLabel } = params;
    const latestProfile = await deps.store.getProfile(owner);
    const currentWatermark = latestProfile.compactedThroughMessageId ?? null;
    if (trigger === 'auto' && currentWatermark !== expectedWatermark) {
      return null;
    }
    const lastMsg = batch[batch.length - 1]!;
    const firstMsg = batch[0]!;
    const chapter = await deps.store.appendCompaction(owner, {
      summary: synthesized.chapterSummary,
      coveredCount: batch.length,
      fromMessageId: firstMsg.id,
      toMessageId: lastMsg.id,
      fromCreatedAt: firstMsg.createdAt,
      toCreatedAt: lastMsg.createdAt,
      mode: synthesized.mode,
      trigger,
      ...(focus?.trim() ? { focus: focus.trim().slice(0, 120) } : {}),
    });

    let promotedMemories = 0;
    for (const mem of synthesized.memoriesToSave) {
      try {
        const scrubbed = redactSensitiveSecrets(mem.content);
        await deps.store.upsertMemory(owner, {
          scope: mem.scope,
          key: mem.key,
          content: scrubbed.text,
          origin: 'auto',
          sourceLabel: sourceLabel ?? 'Auto compaction',
        });
        promotedMemories += 1;
      } catch (err) {
        // Never fail compaction if white-box memory budget is full.
        void err;
      }
    }

    const nowIso = new Date().toISOString();
    await deps.store.updateProfile(owner, {
      compactedDigest: synthesized.rollingSummary,
      compactedThroughMessageId: lastMsg.id,
      compactedMessageCount: (latestProfile.compactedMessageCount ?? 0) + batch.length,
      compactionCount: (latestProfile.compactionCount ?? 0) + 1,
      lastCompactedAt: nowIso,
    });

    await deps.store.upsertActivity(owner, {
      kind: 'memory',
      title: 'Compacted context',
      summary: `${batch.length} messages folded (${synthesized.mode}${promotedMemories > 0 ? `, ${promotedMemories} notes saved` : ''})`,
      status: 'completed',
    });

    await appendAuditBestEffort(owner, {
      action: 'context.compact',
      actorSource: trigger === 'manual' ? 'web' : 'system',
      targetId: chapter.id,
      outcome: synthesized.redactedSecretKinds.length > 0 ? 'redacted' : 'allowed',
      detail: {
        coveredCount: batch.length,
        mode: synthesized.mode,
        trigger,
        promotedMemories,
        ...(focus?.trim() ? { focus: focus.trim().slice(0, 80) } : {}),
      },
    });

    if (synthesized.redactedSecretKinds.length > 0) {
      await appendAuditBestEffort(owner, {
        action: 'security.secret_redacted',
        actorSource: 'system',
        targetId: chapter.id,
        outcome: 'redacted',
        detail: { surface: 'compaction', kinds: synthesized.redactedSecretKinds },
      });
    }

    try {
      await deps.brain?.resetSession?.(owner);
    } catch (err) {
      // Session reset is strictly best-effort.
      void err;
    }

    return { chapter, promotedMemories };
  }

  async function runCompactionCore(
    owner: PersonalAgentOwner,
    opts?: { trigger?: 'auto' | 'manual'; focus?: string; keepRecent?: number; model?: string },
  ): Promise<Omit<PersonalAgentCompactResult, 'state'>> {
    const trigger = opts?.trigger ?? 'manual';
    const [profile, memories] = await Promise.all([
      deps.store.getProfile(owner),
      deps.store.listMemories(owner),
    ]);
    const { uncompacted } = await deps.store.listUncompactedMessages(
      owner,
      profile.compactedThroughMessageId,
      400,
    );
    const selected = selectCompactionBatch(uncompacted, null, {
      trigger,
      keepRecent: opts?.keepRecent,
    });
    if (!selected) {
      return {
        compacted: false,
        coveredCount: 0,
        mode: 'none',
        trigger,
        promotedMemories: 0,
        summary: profile.compactedDigest,
        chapter: null,
      };
    }
    const synthesized = await synthesizeCompaction({
      owner,
      brain: deps.brain,
      existingDigest: profile.compactedDigest,
      batch: selected.batch,
      existingMemories: memories,
      focus: opts?.focus,
      model: opts?.model,
    });
    const committed = await commitCompactionLocked({
      owner,
      expectedWatermark: profile.compactedThroughMessageId ?? null,
      batch: selected.batch,
      synthesized,
      trigger,
      focus: opts?.focus,
      sourceLabel: trigger === 'manual' ? 'Manual compact' : 'Auto compaction',
    });
    if (!committed) {
      return {
        compacted: false,
        coveredCount: 0,
        mode: 'none',
        trigger,
        promotedMemories: 0,
        summary: (await deps.store.getProfile(owner)).compactedDigest,
        chapter: null,
      };
    }
    return {
      compacted: true,
      coveredCount: selected.batch.length,
      mode: synthesized.mode,
      trigger,
      promotedMemories: committed.promotedMemories,
      summary: synthesized.rollingSummary,
      chapter: committed.chapter,
    };
  }

  async function compactNow(
    owner: PersonalAgentOwner,
    opts?: { trigger?: 'auto' | 'manual'; focus?: string; keepRecent?: number; model?: string; locked?: boolean; locale?: string },
  ): Promise<PersonalAgentCompactResult> {
    if (opts?.locked) {
      const res = await runCompactionCore(owner, opts);
      const state = await buildState(owner, { locked: true, locale: opts?.locale });
      return { ...res, state };
    }
    return withOwnerTurnLock(owner, async () => {
      const res = await runCompactionCore(owner, opts);
      const state = await buildState(owner, { locked: true, locale: opts?.locale });
      return { ...res, state };
    });
  }

  function scheduleAutoCompaction(owner: PersonalAgentOwner, model?: string): void {
    const key = ownerKey(owner);
    if (autoCompactingOwners.has(key)) return;
    const job = (async () => {
      const [profile, memories] = await Promise.all([
        deps.store.getProfile(owner),
        deps.store.listMemories(owner),
      ]);
      const { uncompacted } = await deps.store.listUncompactedMessages(
        owner,
        profile.compactedThroughMessageId,
        400,
      );
      const selected = selectCompactionBatch(uncompacted, null, {
        trigger: 'auto',
      });
      if (!selected) return;

      // Run LLM synthesis outside the turn lock so user replies stay snappy.
      const synthesized = await synthesizeCompaction({
        owner,
        brain: deps.brain,
        existingDigest: profile.compactedDigest,
        batch: selected.batch,
        existingMemories: memories,
        model,
      });

      await withOwnerTurnLock(owner, async () => {
        await commitCompactionLocked({
          owner,
          expectedWatermark: profile.compactedThroughMessageId ?? null,
          batch: selected.batch,
          synthesized,
          trigger: 'auto',
          sourceLabel: 'Auto compaction',
        });
      });
    })()
      .catch((err) => {
        console.warn('[personal-agent] Auto compaction failed:', err instanceof Error ? err.message : err);
      })
      .finally(() => {
        if (autoCompactingOwners.get(key) === job) {
          autoCompactingOwners.delete(key);
        }
      });
    autoCompactingOwners.set(key, job);
  }

  async function waitForIdleCompactions(): Promise<void> {
    while (autoCompactingOwners.size > 0) {
      await Promise.allSettled(autoCompactingOwners.values());
    }
  }

  let scheduler: PersonalAgentScheduler | null = null;

  async function executeScheduleLocked(
    owner: PersonalAgentOwner,
    schedule: PersonalAgentScheduledTask,
  ): Promise<void> {
    const now = new Date();
    const nowIso = now.toISOString();
    const nextRunAt = computeNextRunAt(schedule.cadence, now, false);
    const nextStatus = schedule.cadence === 'once' ? 'completed' : schedule.status;
    const [profile, memories, sessions] = await Promise.all([
      deps.store.getProfile(owner),
      deps.store.listMemories(owner),
      deps.sessions.listSessions(owner),
    ]);

    if (schedule.kind === 'creative_task') {
      const hiddenInstructions = buildWorkerHiddenInstructions(memories, schedule.targetPlatform, profile.persona);
      if (deps.sessions.startAsyncSession) {
        let scheduleSettledOnce = false;
        const started = await deps.sessions.startAsyncSession(
          owner,
          {
            title: schedule.title,
            text: schedule.prompt,
            hiddenInstructions,
            requestId: `pa-sched-${randomUUID().slice(0, 12)}`,
          },
          async (settled) => {
            if (scheduleSettledOnce) return;
            scheduleSettledOnce = true;
            await withOwnerTurnLock(owner, async () => {
              const status = settled.approvals.length > 0 ? 'waiting' : settled.state === 'failed' ? 'failed' : 'completed';
              const summary = settled.assistantText || settled.error || `Finished (${settled.state}).`;
              await deps.store.upsertActivity(owner, {
                kind: 'schedule',
                title: schedule.title,
                summary,
                status,
                chatId: settled.chatId,
              });
              await deps.store.appendMessage(owner, {
                role: 'event',
                proactive: true,
                scheduleId: schedule.id,
                title: schedule.title,
                text: summary,
                source: { kind: 'schedule', workerChatId: settled.chatId },
                links: buildSessionLinks(settled.chatId, deps.publicOrigin, mapArtifactsForMessage(settled.artifacts, summary)),
                artifacts: mapArtifactsForMessage(settled.artifacts, summary),
                actions: buildSessionActions(settled.chatId, settled.state, settled.approvals, false),
              });
            });
          },
        );
        await deps.store.updateSchedule(owner, schedule.id, {
          lastRunAt: nowIso,
          nextRunAt,
          runCount: schedule.runCount + 1,
          lastWorkerChatId: started.chatId,
          lastResultSummary: `Dispatched Work Agent session (${started.state}).`,
          status: nextStatus,
        });
        await deps.store.upsertActivity(owner, {
          kind: 'schedule',
          title: schedule.title,
          summary: started.state === 'running' ? 'Dispatched Work Agent session in background.' : `Dispatched Work Agent session (${started.state}).`,
          status: mapStartedStateToActivityStatus(started.state),
          chatId: started.chatId,
        });
        await deps.store.appendMessage(owner, {
          role: 'assistant',
          proactive: true,
          scheduleId: schedule.id,
          title: schedule.title,
          text: `Scheduled task started: "${schedule.title}" is now running in a Work Agent session. I'll share the result here once it's ready.`,
          source: { kind: 'schedule', workerChatId: started.chatId },
          links: buildSessionLinks(started.chatId, deps.publicOrigin),
        });
      } else {
        const res = await deps.sessions.createAndRunSession(owner, {
          title: schedule.title,
          text: schedule.prompt,
          hiddenInstructions,
          requestId: `pa-sched-${randomUUID().slice(0, 12)}`,
        });
        const summary = res.assistantText || res.error || `Finished (${res.state}).`;
        await deps.store.updateSchedule(owner, schedule.id, {
          lastRunAt: nowIso,
          nextRunAt,
          runCount: schedule.runCount + 1,
          lastWorkerChatId: res.chatId,
          lastResultSummary: summary,
          status: nextStatus,
        });
        await deps.store.upsertActivity(owner, {
          kind: 'schedule',
          title: schedule.title,
          summary,
          status: res.state === 'failed' ? 'failed' : 'completed',
          chatId: res.chatId,
        });
        await deps.store.appendMessage(owner, {
          role: 'assistant',
          proactive: true,
          scheduleId: schedule.id,
          title: schedule.title,
          text: summary,
          source: { kind: 'schedule', workerChatId: res.chatId },
          links: buildSessionLinks(res.chatId, deps.publicOrigin, mapArtifactsForMessage(res.artifacts, summary)),
          artifacts: mapArtifactsForMessage(res.artifacts, summary),
        });
      }
      return;
    }

    const pending = sessions.filter((s) => s.pendingApprovalCount > 0);
    const running = sessions.filter((s) => s.state === 'running');
    const ready = sessions.filter((s) => s.state === 'idle' && s.latestProjectKind && s.latestProjectId);
    const bullets: string[] = [];
    if (pending.length > 0) {
      bullets.push(`• ${pending.length} session(s) awaiting approval: ${pending.slice(0, 3).map((s) => s.title).join(', ')}`);
    }
    if (running.length > 0) {
      bullets.push(`• ${running.length} Work Agent task(s) actively running: ${running.slice(0, 3).map((s) => s.title).join(', ')}`);
    }
    if (ready.length > 0) {
      bullets.push(`• ${ready.length} project(s) ready to publish: ${ready.slice(0, 3).map((s) => s.title).join(', ')}`);
    }
    if (bullets.length === 0) {
      bullets.push(
        sessions.length > 0
          ? `• Tracking ${sessions.length} Work Agent session(s). Everything looks calm right now.`
          : '• No active Work Agent sessions yet. Tell me what you want to create whenever you are ready.',
      );
    }
    const focus = memories.find((m) => m.scope === 'working_memory');
    if (focus) {
      bullets.push(`• Current focus from memory: ${focus.content}`);
    }
    const body = `${schedule.description || schedule.prompt}\n\n${bullets.join('\n')}`;
    const focusChat = pending[0] ?? running[0] ?? ready[0] ?? sessions[0];
    const links = focusChat ? buildSessionLinks(focusChat.chatId, deps.publicOrigin) : [];
    const actions = focusChat
      ? buildSessionActions(
          focusChat.chatId,
          focusChat.state,
          focusChat.pendingApprovalCount > 0 ? [{ id: '', title: 'pending' }] : [],
          Boolean(focusChat.latestProjectKind && focusChat.latestProjectId),
        )
      : [];

    await deps.store.updateSchedule(owner, schedule.id, {
      lastRunAt: nowIso,
      nextRunAt,
      runCount: schedule.runCount + 1,
      lastResultSummary: bullets[0]?.replace(/^•\s*/, '') || 'Briefing delivered.',
      status: nextStatus,
    });
    await deps.store.upsertActivity(owner, {
      kind: 'schedule',
      title: schedule.title,
      summary: bullets[0]?.replace(/^•\s*/, '') || 'Proactive briefing delivered.',
      status: pending.length > 0 ? 'waiting' : 'completed',
      chatId: focusChat?.chatId,
    });
    await deps.store.appendMessage(owner, {
      role: 'assistant',
      proactive: true,
      scheduleId: schedule.id,
      title: schedule.title,
      text: body,
      source: { kind: 'schedule', ...(focusChat ? { workerChatId: focusChat.chatId } : {}) },
      links,
      actions,
    });
  }

  function absolutizeAssetLinksInText(raw: string): string {
    const base = deps.publicOrigin.replace(/\/+$/, '');
    if (!base) return raw;
    return raw.replace(
      /(^|[\s("'`[])(\/(?:motion-api|cloud-api|api)\/assets\/[^\s)"'`\]]+)/g,
      (_, prefix: string, rel: string) => `${prefix}${base}${rel}`,
    );
  }

  function buildSettledWorkerPayload(
    titleText: string,
    settled: ChannelSuperAgentTurnResult,
  ) {
    const status: PersonalAgentActivityStatus = settled.approvals.length > 0
      ? 'waiting'
      : settled.state === 'failed'
        ? 'failed'
        : 'completed';
    const summary = settled.assistantText || settled.error || `Finished (${settled.state}).`;
    const artifacts = mapArtifactsForMessage(settled.artifacts, summary);
    const mergedWorkerArtifacts = settled.artifacts.length > 0
      ? settled.artifacts
      : extractAssetArtifactsFromText(summary).map((art) => ({
          id: art.id,
          kind: art.kind,
          title: art.title,
          assetId: art.assetId,
          versionId: art.versionId,
          url: art.url,
          previewUrl: art.previewUrl,
          downloadUrl: art.downloadUrl,
          mimeType: art.mimeType,
        }));
    const hasDeployable = artifacts.some(
      (a) => (a.kind === 'game-project' || a.kind === 'design-project' || a.kind === 'motion-project') && Boolean(a.projectId),
    );
    const title = status === 'waiting'
      ? `Approval needed: ${titleText}`
      : status === 'failed'
        ? `Task issue: ${titleText}`
        : `Finished: ${titleText}`;
    const links = buildSessionLinks(settled.chatId, deps.publicOrigin, artifacts);
    const actions = buildSessionActions(settled.chatId, settled.state, settled.approvals, hasDeployable);
    return {
      status,
      summary,
      title,
      artifacts,
      links,
      actions,
      workerResult: { ...settled, artifacts: mergedWorkerArtifacts },
    };
  }

  function isZhText(s: string): boolean {
    return /[\u4e00-\u9fff]/.test(s);
  }

  function buildFriendlyChatReply(
    text: string,
    autoSaved: readonly ExtractedMemoryCandidate[],
    sessionCount: number,
    memoryCount: number,
    agentName: string = DEFAULT_PERSONAL_AGENT_NAME,
  ): string {
    const zh = isZhText(text);
    if (autoSaved.length > 0) {
      const summary = autoSaved.map((m) => m.content).join(zh ? '；' : '; ');
      return zh
        ? `记下来了：${summary}。之后我会按这个上下文帮你推进和安排任务。`
        : `Got it — I've remembered: ${summary}. I'll keep this in mind as we work together.`;
    }
    if (/thank|谢谢|多谢/i.test(text)) {
      return zh ? '不客气！有新想法或想了解当前任务进度都可以随时告诉我。' : "You're welcome! Let me know whenever you want to check progress or kick something off.";
    }
    if (BRAINSTORM_OR_HOLD_RE.test(text)) {
      return zh
        ? '没问题，我们先不动手生成，先聊创意方向：\n1. **明确核心受众与情绪基调**（如清爽极简、复古像素或高对比视觉）\n2. **收敛主画面焦点与一句核心标语**\n3. **确认交付尺寸与载体**（海报、网页、短视频或小游戏）\n\n你更倾向哪个方向？定下来后告诉我一声，我再启动后台创作。'
        : "Sounds good — I won't start generating yet. Let's shape the direction first:\n1. **Tone & visual style** (minimal editorial, retro pixel, bold high-contrast)\n2. **Hero focal point & key headline**\n3. **Target format** (poster, web prototype, short video, or playable game)\n\nTell me which angle feels right and I'll kick off the build whenever you're ready.";
    }
    if (/(多个任务|多条任务|并行|同时|multiple tasks|parallel|concurrent)/i.test(text)) {
      return zh
        ? `可以！我会把每个创作任务放到独立的后台会话里并行执行，同时你可以继续和我聊天或安排新任务。所有会话和进度都会自动同步到左侧 Tasks 列表和右侧 Activity 抽屉。目前共跟踪 ${sessionCount} 个会话。`
        : `Yes! Each creative task runs in its own parallel background session while we keep chatting. New sessions and live status automatically sync to the left Tasks sidebar and right Activity drawer. Currently tracking ${sessionCount} session(s).`;
    }
    if (/what can you do|who are you|你能做什么|你会做什么|你是谁/i.test(text)) {
      const chineseName = agentName === DEFAULT_PERSONAL_AGENT_NAME ? `${agentName}（欧滴）` : agentName;
      return zh
        ? `我是 ${chineseName}，来自 **OpenDesign**（Open. by design）— 一站式开源全栈 AI 原生创意套件。目前我在跟进 ${sessionCount} 个会话，记下了 ${memoryCount} 条偏好。\n\n我可以帮你：\n• **Design Studio**：交互原型、网页、海报、品牌设计与 PPT\n• **Motion Studio & Audio**：AI 视频、可编辑动效、配音与配乐\n• **Game Studio / OpenGame**：可玩 2D/3D 游戏生成与试玩\n• **多端协同**：跨 Web、Desktop、MCP 与飞书、微信、Discord、Slack 等渠道保持连续记忆`
        : `I'm ${agentName}, the Personal AI Creative Agent of **OpenDesign** (Open. by design) — the open-source full-stack AI-native creative suite, tracking ${sessionCount} session(s) and ${memoryCount} note(s).\n\nI can help you create across:\n• **Design Studio** — UI prototypes, websites, posters, brands, and decks\n• **Motion Studio & Audio** — AI videos, editable motion graphics, voice, and music\n• **Game Studio / OpenGame** — playable 2D/3D games\n• **Connected Channels** — continuous memory across Web, Desktop, MCP, Feishu, WeChat, Slack, Discord, QQ, and Telegram`;
    }
    return zh
      ? `嗨！我是 **OpenDesign**（Open. by design）的 ${agentName}，当前在跟进 ${sessionCount} 个创作会话。\n\n你可以直接让我创作设计、网页、PPT、视频、音频或可玩游戏，也可以发送 \`/sessions\` 查看进度或先和我聊聊创意方向。`
      : `Hello! I'm ${agentName} from **OpenDesign** (Open. by design), currently tracking ${sessionCount} Agent session(s).\n\nAsk me to create designs, websites, decks, videos, audio, or playable games — or send \`/sessions\` to check progress and brainstorm ideas first.`;
  }

  async function dispatchWorkerTask(
    owner: PersonalAgentOwner,
    params: WorkerDispatchParams,
    source: PersonalAgentMessageSource,
    options: OdiBrainTurnOptions,
  ): Promise<WorkerDispatchOutcome> {
    const ctx = ctxFor(owner);
    const profile = await deps.store.getProfile(owner);
    const activityId = randomUUID();
    const prompt = params.prompt.trim();
    const titleText = (params.title?.trim() || prompt.slice(0, 48) || (params.mode === 'continue' ? 'Follow-up task' : 'New task')).slice(0, 80);
    const targetChatId = params.mode === 'continue' ? params.chatId : undefined;

    if (deps.sessions.startAsyncSession && !options.waitForResult) {
      const memories = await deps.store.listMemories(owner);
      if (targetChatId) {
        await deps.store.upsertActivity(owner, {
          id: activityId,
          kind: 'task',
          title: titleText,
          summary: 'Running in background…',
          status: 'in_progress',
          chatId: targetChatId,
          platform: source.platform,
        });
      }
      let workerSettledOnce = false;
      const started = await deps.sessions.startAsyncSession(
        owner,
        {
          ...(targetChatId ? { chatId: targetChatId } : {}),
          title: titleText,
          text: prompt,
          hiddenInstructions: buildWorkerHiddenInstructions(memories, source.platform, profile.persona),
          requestId: `pa-${randomUUID().slice(0, 16)}`,
          channelId: options.channelId,
          model: options.model,
          paidGenerationPolicy: options.paidGenerationPolicy,
          attachments: options.attachments,
        },
        async (settled) => {
          if (workerSettledOnce) return;
          workerSettledOnce = true;
          const payload = await withOwnerTurnLock(owner, async () => {
            const built = buildSettledWorkerPayload(titleText, settled);
            await deps.store.upsertActivity(owner, {
              id: activityId,
              kind: 'task',
              title: titleText,
              summary: built.summary,
              status: built.status,
              chatId: settled.chatId,
              platform: source.platform,
            });
            await deps.store.appendMessage(owner, {
              role: 'event',
              title: built.title,
              text: built.summary,
              source: { kind: 'worker', workerChatId: settled.chatId },
              links: built.links,
              artifacts: built.artifacts,
              actions: built.actions,
              activeWorkerChatId: settled.chatId,
            });
            scheduleAutoCompaction(owner, options.model);
            return built;
          });
          if (options.onAsyncResult) {
            try {
              await options.onAsyncResult({
                title: payload.title,
                text: absolutizeAssetLinksInText(payload.summary),
                links: payload.links,
                artifacts: payload.artifacts,
                actions: payload.actions,
                activeWorkerChatId: settled.chatId,
                workerResult: payload.workerResult,
              });
            } catch (err) {
              // Keep the assistant state healthy even if an external channel fails to deliver.
              console.warn('[personal-agent] Failed to deliver async channel result:', err instanceof Error ? err.message : err);
            }
          }
        },
        options.onProgress,
      );
      await deps.store.updateProfile(owner, { activeWorkerChatId: started.chatId });
      await deps.store.upsertActivity(owner, {
        id: activityId,
        kind: 'task',
        title: titleText,
        summary: started.state === 'running' ? 'Running in background…' : `Started (${started.state}).`,
        status: mapStartedStateToActivityStatus(started.state),
        chatId: started.chatId,
        platform: source.platform,
      });
      return {
        mode: 'started_in_background',
        chatId: started.chatId,
        state: started.state,
        title: titleText,
        links: buildSessionLinks(started.chatId, deps.publicOrigin),
        artifacts: [],
        actions: [],
      };
    }

    await deps.store.upsertActivity(owner, {
      id: activityId,
      kind: 'task',
      title: titleText,
      summary: 'Running in background…',
      status: 'in_progress',
      ...(targetChatId ? { chatId: targetChatId } : {}),
      platform: source.platform,
    });
    const res = targetChatId
      ? await toolSessionsSend(ctx, {
          chatId: targetChatId,
          text: prompt,
          requestId: `pa-${randomUUID().slice(0, 16)}`,
          platform: source.platform,
          channelId: options.channelId,
          model: options.model,
          paidGenerationPolicy: options.paidGenerationPolicy,
          attachments: options.attachments,
          persona: profile.persona,
        })
      : await toolSessionsCreateAndRun(ctx, {
          title: titleText,
          text: prompt,
          requestId: `pa-${randomUUID().slice(0, 16)}`,
          platform: source.platform,
          channelId: options.channelId,
          model: options.model,
          paidGenerationPolicy: options.paidGenerationPolicy,
          attachments: options.attachments,
          persona: profile.persona,
        });
    const built = buildSettledWorkerPayload(titleText, res.data);
    const assistantText = res.data.assistantText
      || (res.data.error ? `Task error: ${res.data.error}` : targetChatId ? `Continued session (${res.data.state}).` : `Started a new task (${res.data.state}).`);
    await deps.store.upsertActivity(owner, {
      id: activityId,
      kind: 'task',
      title: titleText,
      summary: assistantText,
      status: built.status,
      chatId: res.data.chatId,
      platform: source.platform,
    });
    return {
      mode: 'completed',
      chatId: res.data.chatId,
      state: res.data.state,
      title: titleText,
      assistantText,
      error: res.data.error,
      toolCall: res.toolCall,
      links: built.links,
      artifacts: built.artifacts,
      actions: built.actions,
      workerResult: built.workerResult,
    };
  }

  async function executeIntent(
    owner: PersonalAgentOwner,
    intent: DetectedIntent,
    source: PersonalAgentMessageSource,
    options: {
      model?: string;
      paidGenerationPolicy?: 'auto' | 'ask' | 'forbid';
      allowWebDeploy: boolean;
      requireDeployApproval: boolean;
      channelId?: string;
      attachments?: ChannelUploadedAttachment[];
      waitForResult?: boolean;
      onAsyncResult?: (result: PersonalAgentChannelTurnResult) => Promise<void> | void;
    },
  ): Promise<{
    title?: string;
    text: string;
    toolCalls: PersonalAgentToolCallSummary[];
    links: PersonalAgentLinkItem[];
    artifacts?: PersonalAgentArtifactItem[];
    actions: PersonalAgentActionButton[];
    activeWorkerChatId?: string | null;
    workerResult?: ChannelSuperAgentTurnResult;
    command?: string;
    dispatchedBackground?: boolean;
  }> {
    const ctx = ctxFor(owner);
    const profile = await deps.store.getProfile(owner);
    const toolCalls: PersonalAgentToolCallSummary[] = [];
    let links: PersonalAgentLinkItem[] = [];
    let artifacts: PersonalAgentArtifactItem[] | undefined;
    let actions: PersonalAgentActionButton[] = [];
    let title: string | undefined;
    let text = '';
    let activeWorkerChatId: string | null | undefined = profile.activeWorkerChatId;
    let workerResult: ChannelSuperAgentTurnResult | undefined;
    let command: string | undefined;
    let dispatchedBackground = false;

    if (intent.kind === 'help') {
      command = 'help';
      const zh = isZhText(text);
      const [sessionsRes, memoryRes] = await Promise.all([
        toolSessionsList(ctx),
        toolMemoryList(ctx),
      ]);
      toolCalls.push(sessionsRes.toolCall, memoryRes.toolCall);
      title = `OpenDesign · ${profile.name || DEFAULT_PERSONAL_AGENT_NAME}`;
      text = zh
        ? [
            `Open. by design — 一站式开源全栈 AI 原生创意套件。一条持续记忆线程贯穿 Web、Desktop、MCP 与全部已连接消息渠道。当前跟踪 ${sessionsRes.data.length} 个任务，记下 ${memoryRes.data.items.length} 条偏好。`,
            '',
            '产品与开源入口：',
            '• OpenDesign 云端：https://apps.open-design.ai',
            '• GitHub 开源：https://github.com/nexu-io/open-design',
            '• OpenGame：https://github.com/nexu-io/opengame',
            '• OpenMotion：https://github.com/nexu-io/openmotion',
            '',
            '常用指令：',
            '• /sessions — 查看全部任务',
            '• /inspect <#n|id> — 查看摘要、产物与待确认项',
            '• /find <关键词> — 跨任务搜索',
            '• /use <#n|id> [指令] — 聚焦或继续任务',
            '• /approve | /reject — 处理待确认事项',
            '• /stop [#n|id] — 停止运行中的任务',
            '• /deploy [#n|id|game|design|motion] — 发布公开分享链接',
            '• /remember <key>=<value> | /memory | /forget <key>',
            '• /recall <关键词> — 检索完整历史对话',
            '• /compact [主题] — 将早期对话压缩为滚动摘要',
          ].join('\n')
        : [
            `Open. by design — the open-source full-stack AI-native creative suite. One unified thread across Web, Desktop, MCP, and connected messaging apps. Currently managing ${sessionsRes.data.length} task(s) and ${memoryRes.data.items.length} saved note(s).`,
            '',
            'Studios & open-source links:',
            '• OpenDesign Cloud: https://apps.open-design.ai',
            '• GitHub Open Source: https://github.com/nexu-io/open-design',
            '• OpenGame: https://github.com/nexu-io/opengame',
            '• OpenMotion: https://github.com/nexu-io/openmotion',
            '',
            'Quick commands:',
            '• /sessions — list all tasks',
            '• /inspect <#n|id> — inspect digest, outputs, and approvals',
            '• /find <query> — search across tasks',
            '• /use <#n|id> [prompt] — focus or continue a task',
            '• /approve | /reject — resolve waiting approvals',
            '• /stop [#n|id] — stop a running task',
            '• /deploy [#n|id|game|design|motion] — publish a live share link',
            '• /remember <key>=<value> | /memory | /forget <key>',
            '• /recall <query> — search full conversation archive',
            '• /compact [focus] — summarize earlier messages into rolling memory',
          ].join('\n');
      links = zh
        ? [
            { label: 'OpenDesign 云端', url: 'https://apps.open-design.ai' },
            { label: 'GitHub 开源', url: 'https://github.com/nexu-io/open-design' },
          ]
        : [
            { label: 'OpenDesign Cloud', url: 'https://apps.open-design.ai' },
            { label: 'GitHub Open Source', url: 'https://github.com/nexu-io/open-design' },
          ];
    } else if (intent.kind === 'sessions_list') {
      command = 'sessions';
      const res = await toolSessionsList(ctx);
      toolCalls.push(res.toolCall);
      title = 'Managed sessions';
      if (res.data.length === 0) {
        text = 'No Agent sessions yet. Send a creative request to spin up your first task.';
      } else {
        text = res.data.slice(0, 10).map((s, idx) => formatSessionLine(s, idx, profile.activeWorkerChatId)).join('\n');
        const first = res.data[0]!;
        links = buildSessionLinks(first.chatId, deps.publicOrigin);
        actions = buildSessionActions(
          first.chatId,
          first.state,
          first.pendingApprovalCount > 0 ? [{ id: '', title: 'pending' }] : [],
          Boolean(first.latestProjectKind && first.latestProjectId),
        );
      }
    } else if (intent.kind === 'sessions_inspect') {
      command = 'inspect';
      const res = await toolSessionsInspect(ctx, intent.target);
      toolCalls.push(res.toolCall);
      if (!res.data) {
        text = 'Could not find that session. Run /sessions to see available sessions.';
      } else {
        const d = res.data;
        title = d.title;
        const lines = [`State: ${d.state} · Messages: ${d.messageCount} · Artifacts: ${d.artifactCount}`];
        if (d.approvals.length > 0) {
          lines.push(`Pending approval: ${d.approvals.map((a) => a.title).join(', ')}`);
        }
        if (d.digest.trim()) {
          lines.push('', d.digest.trim().slice(0, 1200));
        }
        text = lines.join('\n');
        links = buildSessionLinks(d.chatId, deps.publicOrigin, d.artifacts);
        actions = buildSessionActions(
          d.chatId,
          d.state,
          d.approvals,
          Boolean(d.latestProjectKind && d.latestProjectId),
        );
      }
    } else if (intent.kind === 'sessions_search') {
      command = 'find';
      const res = await toolSessionsSearch(ctx, intent.query);
      toolCalls.push(res.toolCall);
      title = `Search: ${intent.query || 'all'}`;
      if (res.data.length === 0) {
        text = `No sessions matched "${intent.query}".`;
      } else {
        text = res.data.slice(0, 8).map((s, idx) => formatSessionLine(s, idx, profile.activeWorkerChatId)).join('\n');
        links = buildSessionLinks(res.data[0]!.chatId, deps.publicOrigin);
      }
    } else if (intent.kind === 'sessions_use') {
      command = 'use';
      const target = await resolveSessionTarget(ctx, intent.target);
      if (!target) {
        toolCalls.push({ name: 'sessions_inspect', summary: 'Session not found', ok: false });
        text = `Could not find session "${intent.target}". Run /sessions to see the list.`;
      } else if (intent.prompt) {
        // Forward attachments and persona to toolSessionsSend so `/use` continuations match normal turns.
        const sendRes = await toolSessionsSend(ctx, {
          chatId: target.chatId,
          title: target.title,
          text: intent.prompt,
          requestId: `pa-${randomUUID().slice(0, 16)}`,
          platform: source.platform,
          channelId: options.channelId,
          model: options.model,
          paidGenerationPolicy: options.paidGenerationPolicy,
          attachments: options.attachments,
          persona: profile.persona,
        });
        toolCalls.push(sendRes.toolCall);
        workerResult = sendRes.data;
        activeWorkerChatId = sendRes.data.chatId;
        title = target.title;
        text = sendRes.data.assistantText
          || (sendRes.data.error ? `Task error: ${sendRes.data.error}` : `Continued session (${sendRes.data.state}).`);
        artifacts = mapArtifactsForMessage(sendRes.data.artifacts, text);
        links = buildSessionLinks(sendRes.data.chatId, deps.publicOrigin, artifacts);
        const hasDeployable = artifacts.some(
          (a) => (a.kind === 'game-project' || a.kind === 'design-project' || a.kind === 'motion-project') && Boolean(a.projectId),
        );
        actions = buildSessionActions(sendRes.data.chatId, sendRes.data.state, sendRes.data.approvals, hasDeployable);
      } else {
        await deps.store.updateProfile(owner, { activeWorkerChatId: target.chatId });
        activeWorkerChatId = target.chatId;
        toolCalls.push({ name: 'sessions_inspect', summary: `Focused ${target.title}`, ok: true });
        title = `Focused: ${target.title}`;
        text = `Active session set to ${target.title} (${target.state}). Say "continue ..." or send /deploy to act on it.`;
        links = buildSessionLinks(target.chatId, deps.publicOrigin);
        actions = buildSessionActions(
          target.chatId,
          target.state,
          target.pendingApprovalCount > 0 ? [{ id: '', title: 'pending' }] : [],
          Boolean(target.latestProjectKind && target.latestProjectId),
        );
      }
    } else if (intent.kind === 'sessions_rename') {
      command = 'rename';
      const target = await resolveSessionTarget(ctx, intent.target);
      if (!target) {
        toolCalls.push({ name: 'sessions_rename', summary: 'Session not found', ok: false });
        text = `Could not find session "${intent.target}".`;
      } else {
        const res = await toolSessionsRename(ctx, target.chatId, intent.title);
        toolCalls.push(res.toolCall);
        text = res.data ? `Renamed session to "${intent.title}".` : 'Could not rename that session.';
        links = buildSessionLinks(target.chatId, deps.publicOrigin);
      }
    } else if (intent.kind === 'sessions_approve' || intent.kind === 'sessions_reject') {
      const action = intent.kind === 'sessions_approve' ? 'approve' : 'reject';
      command = action;
      const sessions = await deps.sessions.listSessions(owner);
      const target = intent.target
        ? await resolveSessionTarget(ctx, intent.target, sessions)
        : sessions.find((s) => s.pendingApprovalCount > 0)
          ?? await resolveSessionTarget(ctx, undefined, sessions);
      if (!target) {
        toolCalls.push({ name: 'sessions_control', summary: 'No waiting session', ok: false });
        text = 'There are no pending approvals right now.';
      } else {
        const res = await toolSessionsControl(ctx, {
          chatId: target.chatId,
          action,
          approvalId: intent.approvalId,
        });
        toolCalls.push(res.toolCall);
        title = res.data.ok ? (action === 'approve' ? 'Approval granted' : 'Approval rejected') : 'Approval check';
        text = res.data.turnResult?.assistantText
          ? `${res.data.message}\n\n${res.data.turnResult.assistantText}`
          : res.data.message;
        workerResult = res.data.turnResult;
        links = buildSessionLinks(target.chatId, deps.publicOrigin, res.data.turnResult?.artifacts);
      }
    } else if (intent.kind === 'sessions_stop') {
      command = 'stop';
      const sessions = await deps.sessions.listSessions(owner);
      const target = intent.target
        ? await resolveSessionTarget(ctx, intent.target, sessions)
        : sessions.find((s) => s.state === 'running')
          ?? await resolveSessionTarget(ctx, undefined, sessions);
      if (!target) {
        toolCalls.push({ name: 'sessions_control', summary: 'No running session', ok: false });
        text = 'No active session found to stop.';
      } else {
        const res = await toolSessionsControl(ctx, { chatId: target.chatId, action: 'stop' });
        toolCalls.push(res.toolCall);
        title = 'Task stopped';
        text = res.data.message;
        links = buildSessionLinks(target.chatId, deps.publicOrigin);
      }
    } else if (intent.kind === 'deploy') {
      command = 'deploy';
      if (!options.allowWebDeploy) {
        toolCalls.push({ name: 'workspace_publish', summary: 'Disabled by channel policy', ok: false });
        text = 'Web publishing is turned off for this channel.';
      } else {
        const target = intent.target ? await resolveSessionTarget(ctx, intent.target) : null;
        const res = await toolWorkspacePublish(ctx, {
          chatId: target?.chatId,
          targetKind: intent.targetKind,
          requireApproval: options.requireDeployApproval,
          channelPlatform: source.platform,
        });
        toolCalls.push(res.toolCall);
        if (res.data.status === 'published') {
          title = 'Published live';
          text = `Your ${res.data.targetKind} project is live!${res.data.url ? `\n${res.data.url}` : ''}`;
          if (res.data.url) links = [{ label: 'Open live link', url: res.data.url }];
          await deps.store.upsertActivity(owner, {
            kind: 'publish',
            title: `Published ${res.data.targetKind}`,
            summary: res.data.url ?? 'Live link ready',
            status: 'completed',
            platform: source.platform,
          });
        } else if (res.data.status === 'approval_required') {
          title = 'Approval needed to publish';
          text = 'Confirm publishing in the browser to make this project public.';
          if (res.data.approvalUrl) links = [{ label: 'Confirm publish', url: res.data.approvalUrl }];
          await deps.store.upsertActivity(owner, {
            kind: 'publish',
            title: `Publish approval (${res.data.targetKind})`,
            summary: 'Waiting for browser confirmation',
            status: 'waiting',
            platform: source.platform,
          });
        } else {
          title = 'Not ready to publish yet';
          text = res.data.message || 'Create a game, website, or video project first, then publish it from here.';
        }
      }
    } else if (intent.kind === 'memory_list') {
      command = 'memory';
      const res = await toolMemoryList(ctx);
      toolCalls.push(res.toolCall);
      title = 'Saved memory';
      const { items, limits } = res.data;
      if (items.length === 0) {
        text = `No saved notes yet. About you: ${limits.userProfileUsedChars}/${limits.userProfileMaxChars} chars · Working notes: ${limits.workingMemoryUsedChars}/${limits.workingMemoryMaxChars} chars.`;
      } else {
        const lines = items.map((m) => `• [${m.scope === 'user_profile' ? 'About you' : 'Working'}] ${m.key}: ${m.content}`);
        lines.push('', `Budget — About you: ${limits.userProfileUsedChars}/${limits.userProfileMaxChars} · Working notes: ${limits.workingMemoryUsedChars}/${limits.workingMemoryMaxChars}`);
        text = lines.join('\n');
      }
    } else if (intent.kind === 'memory_upsert') {
      command = 'remember';
      try {
        const res = await toolMemoryUpsert(ctx, {
          scope: intent.scope,
          key: intent.key,
          content: intent.content,
        });
        toolCalls.push(res.toolCall);
        title = 'Remembered';
        const scopeLabel = res.data.scope === 'user_profile' ? 'About you' : 'Working notes';
        text = `Saved to ${scopeLabel}: ${res.data.key} = ${res.data.content}`;
        await deps.store.upsertActivity(owner, {
          kind: 'memory',
          title: `Saved memory: ${res.data.key}`,
          summary: res.data.content,
          status: 'completed',
          platform: source.platform,
        });
      } catch (err) {
        const msg = isCloudError(err) ? err.message : (err instanceof Error ? err.message : 'Could not save memory.');
        toolCalls.push({ name: 'memory_upsert', summary: 'Over budget', ok: false });
        title = 'Memory limit reached';
        text = msg;
      }
    } else if (intent.kind === 'memory_delete') {
      command = 'forget';
      const res = await toolMemoryDelete(ctx, intent.idOrKey);
      toolCalls.push(res.toolCall);
      text = res.data ? `Removed "${intent.idOrKey}" from memory.` : `Could not find memory "${intent.idOrKey}".`;
    } else if (intent.kind === 'compact') {
      command = 'compact';
      const compacted = await runCompactionCore(owner, {
        trigger: 'manual',
        focus: intent.focus,
        model: options.model,
      });
      const zh = isZhText(intent.focus ?? '');
      toolCalls.push({
        name: 'context_compact',
        summary: compacted.compacted
          ? `Compacted ${compacted.coveredCount} msg${compacted.coveredCount === 1 ? '' : 's'} (${compacted.mode})`
          : 'Nothing new to compact',
        ok: true,
      });
      title = zh ? '上下文已压缩' : 'Context compacted';
      if (!compacted.compacted) {
        text = zh
          ? '当前未压缩消息还较少，暂不需要压缩。所有历史消息已完整归档，随时可以检索召回。'
          : 'Nothing new to compact right now — the recent window is already concise, and all earlier messages remain losslessly archived.';
      } else {
        const preview = compacted.chapter?.summary?.trim() || compacted.summary?.trim() || '';
        const modeLabel = compacted.mode === 'llm' ? 'LLM summary' : 'structured digest';
        text = zh
          ? `已将 ${compacted.coveredCount} 条较早消息整理进滚动摘要（${compacted.mode === 'llm' ? 'LLM 摘要' : '结构化摘要'}${compacted.promotedMemories > 0 ? `，自动沉淀 ${compacted.promotedMemories} 条记忆` : ''}）。原始消息仍完整归档可随时召回。${preview ? `\n\n${preview}` : ''}`
          : `Compacted ${compacted.coveredCount} earlier message(s) into the rolling summary (${modeLabel}${compacted.promotedMemories > 0 ? `, promoted ${compacted.promotedMemories} note(s) to memory` : ''}). All originals stay archived for on-demand recall.${preview ? `\n\n${preview}` : ''}`;
      }
    } else if (intent.kind === 'history_search') {
      command = 'recall';
      const res = await toolRecallUnified(ctx, {
        query: intent.query,
        platform: intent.platform,
        limit: 8,
      });
      toolCalls.push(res.toolCall);
      const zh = isZhText(intent.query) || Boolean(intent.platform && /[\u4e00-\u9fff]/.test(intent.query));
      const { memories, sessions, compactionChapters, messages: msgHits } = res.data;
      title = zh
        ? `统一召回：${intent.query || intent.platform || '全部'}`
        : `Unified recall: ${intent.query || intent.platform || 'all'}`;
      if (memories.length === 0 && sessions.length === 0 && compactionChapters.length === 0 && msgHits.length === 0) {
        text = zh
          ? `在记忆、会话与完整历史归档中没有找到与「${intent.query || intent.platform}」相关的记录。`
          : `No matching notes, sessions, or archived messages found for "${intent.query || intent.platform}".`;
      } else {
        const sections: string[] = [];
        if (memories.length > 0) {
          sections.push(
            (zh ? '**记忆偏好**' : '**Memories**'),
            ...memories.slice(0, 4).map((m) => `• ${m.key}: ${m.content}`),
          );
        }
        if (sessions.length > 0) {
          sections.push(
            (sections.length > 0 ? '\n' : '') + (zh ? '**相关会话**' : '**Work Agent Sessions**'),
            ...sessions.slice(0, 4).map((s, i) => `• ${formatSessionLine(s, i, profile.activeWorkerChatId)}`),
          );
          links = buildSessionLinks(sessions[0]!.chatId, deps.publicOrigin);
        }
        if (compactionChapters.length > 0) {
          sections.push(
            (sections.length > 0 ? '\n' : '') + (zh ? '**历史摘要章节**' : '**Summary Chapters**'),
            ...compactionChapters.slice(-2).map((c) => `• ${c.summary.slice(0, 180)}`),
          );
        }
        if (msgHits.length > 0) {
          sections.push(
            (sections.length > 0 ? '\n' : '') + (zh ? '**归档消息**' : '**Archived Messages**'),
            ...msgHits.map((h, i) => {
              const stamp = h.createdAt ? h.createdAt.slice(0, 16).replace('T', ' ') : '';
              return `${i + 1}. [${stamp} · ${h.origin} · ${h.role}] ${h.snippet}`;
            }),
          );
        }
        text = sections.join('\n');
      }
      await appendAuditBestEffort(owner, {
        action: 'archive.search',
        actorSource: source.kind === 'channel' ? 'channel' : 'web',
        outcome: res.data.flaggedInjectionCount > 0 ? 'redacted' : 'allowed',
        detail: {
          query: intent.query.slice(0, 80),
          ...(intent.platform ? { platform: intent.platform } : {}),
          hitCount: msgHits.length,
          sessionCount: sessions.length,
        },
      });
    } else if (intent.kind === 'schedule_create') {
      command = 'schedule';
      const nextRunAt = computeNextRunAt(intent.cadence, new Date(), true);
      const created = await deps.store.createSchedule(owner, {
        title: intent.title,
        description: `Automated ${formatScheduleLabel(intent.cadence).toLowerCase()} follow-up`,
        prompt: intent.prompt,
        kind: looksLikeTaskRequest(intent.prompt) ? 'creative_task' : 'briefing',
        cadence: intent.cadence,
        scheduleLabel: formatScheduleLabel(intent.cadence),
        status: 'active',
        nextRunAt,
      });
      await deps.store.upsertActivity(owner, {
        kind: 'schedule',
        title: `Scheduled: ${created.title}`,
        summary: created.scheduleLabel,
        status: 'completed',
        platform: source.platform,
      });
      title = 'Follow-up scheduled';
      const manualHintZh = !schedulerSupported ? '（当前云端实例未开启自动后台轮询，可在「帮你跟进」面板随时点击「立即运行」触发）' : '';
      const manualHintEn = !schedulerSupported ? ' (Automatic background ticks are disabled on this cloud server — trigger it anytime via Run now in Follow up.)' : '';
      text = isZhText(intent.prompt)
        ? `已帮你创建定时跟进「${created.title}」（${created.scheduleLabel}）${manualHintZh}。你可以在底部「帮你跟进」里随时查看、立即运行或暂停。`
        : `Scheduled "${created.title}" (${created.scheduleLabel}).${manualHintEn} Open Follow up anytime to run it now, pause, or edit it.`;
    } else if (intent.kind === 'persona_update') {
      command = 'persona';
      await deps.store.updateProfile(owner, { persona: intent.persona });
      title = 'Persona updated';
      text = isZhText(intent.persona)
        ? '好的，我已经更新了协作风格设定，接下来的对话和后台任务都会按这个方式配合你。'
        : "Got it — I've updated my persona and will reflect this style across future replies and Work Agent runs.";
    } else if (intent.kind === 'new_task' && !intent.prompt) {
      command = 'new';
      await deps.store.updateProfile(owner, { activeWorkerChatId: null });
      activeWorkerChatId = null;
      text = 'Ready for a fresh task — tell me what you want to make and I will run it in the background.';
    } else if (intent.kind === 'clarify_task') {
      const zh = isZhText(intent.prompt);
      text = zh
        ? '在后台启动创作前，先快速确认两个关键方向（直接回复编号或一句话补充即可，确认后立刻开做）：\n1. **核心玩法或版式结构**（推荐默认：经典街机闯关 / 清晰单页主视觉 + 核心卖点区）\n2. **画面与交互偏好**（例如横屏还是竖屏、偏写实还是像素/扁平风）'
        : 'Before I spin up the background build, let\'s quickly lock two details (reply with a quick preference or "use default" and I\'ll start right away):\n1. **Core loop or layout structure** (Recommended default: classic arcade action loop / clean hero + feature showcase)\n2. **Visual & viewport style** (e.g. desktop 16:9 vs. mobile 9:16, pixel/stylized vs. modern minimal)';
    } else if (intent.kind === 'casual_chat') {
      const [sessionsList, memList] = await Promise.all([
        deps.sessions.listSessions(owner),
        deps.store.listMemories(owner),
      ]);
      text = buildFriendlyChatReply(intent.text, [], sessionsList.length, memList.length, profile.name || DEFAULT_PERSONAL_AGENT_NAME);
    } else if (intent.kind === 'continue_active' && profile.activeWorkerChatId) {
      const dispatched = await dispatchWorkerTask(
        owner,
        { mode: 'continue', chatId: profile.activeWorkerChatId, prompt: intent.prompt },
        source,
        options,
      );
      activeWorkerChatId = dispatched.chatId;
      if (dispatched.mode === 'started_in_background') dispatchedBackground = true;
      if (dispatched.toolCall) toolCalls.push(dispatched.toolCall);
      if (dispatched.workerResult) workerResult = dispatched.workerResult;
      if (dispatched.artifacts.length > 0) artifacts = dispatched.artifacts;
      links = dispatched.links;
      actions = dispatched.actions;
      text = dispatched.mode === 'started_in_background'
        ? (isZhText(intent.prompt)
            ? `已在后台继续推进「${dispatched.title}」，完成后我会在这里告诉你。你可以继续和我聊天或安排其他任务。`
            : `Continuing "${dispatched.title}" in the background — I'll update you here as soon as it's done. Feel free to keep chatting in the meantime.`)
        : (dispatched.assistantText || `Continued session (${dispatched.state}).`);
    } else {
      const prompt = intent.kind === 'new_task'
        ? (intent.prompt ?? '')
        : intent.prompt;
      const dispatched = await dispatchWorkerTask(
        owner,
        { mode: 'new', prompt },
        source,
        options,
      );
      activeWorkerChatId = dispatched.chatId;
      if (dispatched.mode === 'started_in_background') dispatchedBackground = true;
      if (dispatched.toolCall) toolCalls.push(dispatched.toolCall);
      if (dispatched.workerResult) workerResult = dispatched.workerResult;
      if (dispatched.artifacts.length > 0) artifacts = dispatched.artifacts;
      links = dispatched.links;
      actions = dispatched.actions;
      text = dispatched.mode === 'started_in_background'
        ? (isZhText(prompt)
            ? `已经在后台开始执行「${dispatched.title}」，你可以在右侧 Activity 查看进度，完成后我会在这里通知你。`
            : `Started "${dispatched.title}" in the background — track it in Activity, and I'll ping you here when it's ready. Feel free to keep chatting.`)
        : (dispatched.assistantText || `Started a new task (${dispatched.state}).`);
    }

    return {
      title,
      text,
      toolCalls,
      links,
      ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
      actions,
      activeWorkerChatId,
      workerResult,
      command,
      ...(dispatchedBackground ? { dispatchedBackground: true } : {}),
    };
  }

  async function handleTurn(
    owner: PersonalAgentOwner,
    input: PersonalAgentTurnInput,
    source: PersonalAgentMessageSource = { kind: 'web' },
    channelOpts?: {
      command?: string;
      commandArgs?: string;
      channelId?: string;
      attachments?: ChannelUploadedAttachment[];
      allowWebDeploy?: boolean;
      requireDeployApproval?: boolean;
      waitForResult?: boolean;
      onProgress?: (event: PersonalAgentProgressEvent) => Promise<void> | void;
      onAsyncResult?: (result: PersonalAgentChannelTurnResult) => Promise<void> | void;
      signal?: AbortSignal;
      requestId?: string;
    },
  ): Promise<PersonalAgentTurnResponse & { workerResult?: ChannelSuperAgentTurnResult; command?: string; dispatchedBackground?: boolean }> {
    const text = input.text.trim();
    if (!text) {
      throw new Error('Message text is required.');
    }
    return withOwnerTurnLock(owner, async () => {
      if (input.activeWorkerChatId !== undefined) {
        await deps.store.updateProfile(owner, { activeWorkerChatId: input.activeWorkerChatId });
      }
      const replyTarget = input.replyToMessageId
        ? await deps.store.getMessageById(owner, input.replyToMessageId)
        : null;
      const replyTo: PersonalAgentMessageReplyRef | undefined = replyTarget
        ? {
            messageId: replyTarget.id,
            role: replyTarget.role,
            preview: replyTarget.text
              .replace(/```[\s\S]*?```/g, ' ')
              .replace(/[*_`~#>]+/g, '')
              .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 140),
          }
        : undefined;
      const reasoningText = replyTo
        ? `[Replying to earlier ${replyTo.role === 'user' ? 'user' : 'assistant'} message: "${replyTo.preview}"]\n\n${text}`
        : text;
      const userMessage = await deps.store.appendMessage(owner, {
        role: 'user',
        text,
        source,
        ...(replyTo ? { replyTo } : {}),
      });

      const autoSaved: ExtractedMemoryCandidate[] = [];
      const extracted = extractMemoriesFromMessage(text);
      const sourceLabel = source.kind === 'channel'
        ? (source.channelName || source.platform || 'Channel')
        : 'Web';
      for (const candidate of extracted) {
        try {
          const scrubbed = redactSensitiveSecrets(candidate.content);
          await deps.store.upsertMemory(owner, {
            scope: candidate.scope,
            key: candidate.key,
            content: scrubbed.text,
            origin: 'auto',
            sourceLabel,
          });
          if (scrubbed.redactedCount > 0) {
            await appendAuditBestEffort(owner, {
              action: 'security.secret_redacted',
              actorSource: source.kind === 'channel' ? 'channel' : 'web',
              outcome: 'redacted',
              detail: { surface: 'auto_memory', kinds: scrubbed.kinds, count: scrubbed.redactedCount },
            });
          }
          autoSaved.push({ ...candidate, content: scrubbed.text });
          // Always store scrubbed text in activity summaries (never raw candidate.content).
          await deps.store.upsertActivity(owner, {
            kind: 'memory',
            title: `Remembered: ${candidate.key}`,
            summary: scrubbed.text,
            status: 'completed',
            platform: source.platform,
          });
        } catch (err) {
          // Never fail a conversation turn if memory budget is full.
          void err;
        }
      }

      const turnOptions: OdiBrainTurnOptions = {
        model: input.model,
        paidGenerationPolicy: input.paidGenerationPolicy,
        allowWebDeploy: channelOpts?.allowWebDeploy ?? true,
        requireDeployApproval: channelOpts?.requireDeployApproval ?? false,
        channelId: channelOpts?.channelId ?? source.channelId,
        attachments: channelOpts?.attachments,
        waitForResult: channelOpts?.waitForResult,
        onProgress: channelOpts?.onProgress,
        onAsyncResult: channelOpts?.onAsyncResult,
        signal: channelOpts?.signal,
        requestId: channelOpts?.requestId ?? `pa-turn-${randomUUID().slice(0, 12)}`,
      };
      const isExplicitSlash = Boolean(channelOpts?.command) || Boolean(parseSlash(text));
      let outcome: Awaited<ReturnType<typeof executeIntent>> | null = null;

      if (!isExplicitSlash && deps.brain) {
        try {
          const liveProfile = await deps.store.getProfile(owner);
          const { compactedCount, uncompacted } = await deps.store.listUncompactedMessages(
            owner,
            liveProfile.compactedThroughMessageId,
            200,
          );
          const archiveInfo = await buildArchiveContextInfo(
            owner,
            liveProfile,
            uncompacted.length,
            compactedCount,
          );
          outcome = await runOdiBrainTurn({
            brain: deps.brain,
            metaCtx: ctxFor(owner),
            owner,
            profile: {
              ...liveProfile,
              compactedThroughMessageId: null,
            },
            messages: uncompacted,
            currentUserMessageId: userMessage.id,
            userText: reasoningText,
            source,
            autoSavedMemories: autoSaved,
            turnOptions,
            dispatchWorkerTask,
            archiveInfo,
            compactContext: async (focus?: string) => {
              const res = await runCompactionCore(owner, {
                trigger: 'manual',
                focus,
                model: turnOptions.model,
              });
              return {
                compacted: res.compacted,
                coveredCount: res.coveredCount,
                mode: res.mode,
                promotedMemories: res.promotedMemories,
                summary: res.summary,
              };
            },
          });
        } catch (err) {
          // Billing preflight denials and cloud LLM security guardrails must fail closed (0 fallback / 0 worker spawns).
          if (isFatalBrainError(err)) {
            throw err;
          }
          console.warn('[personal-agent] Brain turn failed, falling back to deterministic router:', err instanceof Error ? err.message : err);
          outcome = null;
        }
      }

      if (!outcome) {
        const liveProfile = await deps.store.getProfile(owner);
        const recentAssistantAskedClarify = !isExplicitSlash && Boolean(
          (await deps.store.listMessagesPage(owner, { limit: 4 })).messages
            .slice(0, -1)
            .reverse()
            .find((m) => m.role === 'assistant')?.text.match(/确认两个关键方向|quickly lock two details/),
        );
        const rawIntent = recentAssistantAskedClarify
          ? {
              kind: 'run_task' as const,
              prompt: `${(await deps.store.listMessagesPage(owner, { limit: 4 })).messages.filter((m) => m.role === 'user').slice(-2, -1)[0]?.text ?? ''}\n${text}`.trim(),
            }
          : detectIntent(text, channelOpts?.command, channelOpts?.commandArgs, {
              hasActiveSession: Boolean(liveProfile.activeWorkerChatId),
              hasAttachments: Boolean(channelOpts?.attachments && channelOpts.attachments.length > 0),
              replyToWorker: Boolean(replyTarget?.source.workerChatId || replyTarget?.activeWorkerChatId),
            });
        const intent: DetectedIntent = !recentAssistantAskedClarify && rawIntent.kind === 'run_task' && autoSaved.length > 0 && !looksLikeTaskRequest(text)
          ? { kind: 'casual_chat', text }
          : rawIntent;

        if (intent.kind === 'casual_chat') {
          const [sessionsList, memList] = await Promise.all([
            deps.sessions.listSessions(owner),
            deps.store.listMemories(owner),
          ]);
          outcome = {
            text: buildFriendlyChatReply(text, autoSaved, sessionsList.length, memList.length, liveProfile.name || DEFAULT_PERSONAL_AGENT_NAME),
            toolCalls: [],
            links: [],
            actions: [],
            activeWorkerChatId: liveProfile.activeWorkerChatId,
          };
        } else {
          outcome = await executeIntent(
            owner,
            intent.kind === 'run_task' && replyTo
              ? { ...intent, prompt: reasoningText }
              : intent,
            source,
            turnOptions,
          );
        }
      }
      const assistantMessage = await deps.store.appendMessage(owner, {
        role: 'assistant',
        title: outcome.title,
        text: outcome.text,
        source: { kind: source.kind, platform: source.platform, channelName: source.channelName },
        toolCalls: outcome.toolCalls,
        links: outcome.links,
        ...(outcome.artifacts && outcome.artifacts.length > 0 ? { artifacts: outcome.artifacts } : {}),
        actions: outcome.actions,
        activeWorkerChatId: outcome.activeWorkerChatId ?? null,
      });
      if (outcome.command !== 'compact') {
        scheduleAutoCompaction(owner, turnOptions.model);
      }
      const state = await buildState(owner, { locked: true, locale: input.locale });
      return {
        userMessage,
        assistantMessage,
        state,
        workerResult: outcome.workerResult,
        command: outcome.command,
        ...(outcome.dispatchedBackground ? { dispatchedBackground: true } : {}),
      };
    });
  }

  async function runSessionAction(
    owner: PersonalAgentOwner,
    chatId: string,
    input: PersonalAgentSessionActionInput,
    opts?: PersonalAgentStateLocaleOption,
  ): Promise<PersonalAgentStateSnapshot> {
    return withOwnerTurnLock(owner, async () => {
      const ctx = ctxFor(owner);
      let title: string | undefined;
      let text = '';
      let toolCalls: PersonalAgentToolCallSummary[] = [];
      let links: PersonalAgentLinkItem[] = buildSessionLinks(chatId, deps.publicOrigin);
      let artifacts: PersonalAgentArtifactItem[] | undefined;
      let actions: PersonalAgentActionButton[] = [];

      if (input.action === 'focus') {
        await deps.store.updateProfile(owner, { activeWorkerChatId: chatId });
        return buildState(owner, { locked: true, locale: opts?.locale });
      } else if (input.action === 'inspect') {
        const res = await toolSessionsInspect(ctx, chatId);
        toolCalls = [res.toolCall];
        if (res.data) {
          title = res.data.title;
          text = res.data.digest.trim() || `State: ${res.data.state} · Messages: ${res.data.messageCount} · Artifacts: ${res.data.artifactCount}`;
          artifacts = mapArtifactsForMessage(res.data.artifacts, text);
          links = buildSessionLinks(chatId, deps.publicOrigin, artifacts);
          actions = buildSessionActions(chatId, res.data.state, res.data.approvals, Boolean(res.data.latestProjectKind && res.data.latestProjectId));
        } else {
          text = 'Could not load that session.';
        }
      } else if (input.action === 'send') {
        const prompt = input.text?.trim() ?? '';
        const res = await toolSessionsSend(ctx, {
          chatId,
          text: prompt,
          requestId: `pa-${randomUUID().slice(0, 16)}`,
        });
        toolCalls = [res.toolCall];
        text = res.data.assistantText || `Sent message to session (${res.data.state}).`;
        artifacts = mapArtifactsForMessage(res.data.artifacts, text);
        links = buildSessionLinks(res.data.chatId, deps.publicOrigin, artifacts);
      } else if (input.action === 'stop') {
        const res = await toolSessionsControl(ctx, { chatId, action: 'stop' });
        toolCalls = [res.toolCall];
        title = 'Task stopped';
        text = res.data.message;
      } else if (input.action === 'approve' || input.action === 'reject') {
        const res = await toolSessionsControl(ctx, {
          chatId,
          action: input.action,
          approvalId: input.approvalId,
        });
        toolCalls = [res.toolCall];
        title = input.action === 'approve' ? 'Approval granted' : 'Approval rejected';
        text = res.data.turnResult?.assistantText
          ? `${res.data.message}\n\n${res.data.turnResult.assistantText}`
          : res.data.message;
        artifacts = mapArtifactsForMessage(res.data.turnResult?.artifacts, text);
        links = buildSessionLinks(chatId, deps.publicOrigin, artifacts);
      } else if (input.action === 'deploy') {
        const res = await toolWorkspacePublish(ctx, { chatId });
        toolCalls = [res.toolCall];
        if (res.data.status === 'published') {
          title = 'Published live';
          text = `Your ${res.data.targetKind} project is live!${res.data.url ? `\n${res.data.url}` : ''}`;
          if (res.data.url) links = [{ label: 'Open live link', url: res.data.url }];
        } else {
          title = 'Publish status';
          text = res.data.message || `Status: ${res.data.status}`;
        }
      }

      await deps.store.appendMessage(owner, {
        role: 'event',
        title,
        text,
        source: { kind: 'worker', workerChatId: chatId },
        toolCalls,
        links,
        ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
        actions,
        activeWorkerChatId: (await deps.store.getProfile(owner)).activeWorkerChatId,
      });

      return buildState(owner, { locked: true, locale: opts?.locale });
    });
  }

  async function ingestWorkerEvent(
    owner: PersonalAgentOwner,
    event: { chatId: string; title?: string; text: string },
  ): Promise<PersonalAgentMessage> {
    return withOwnerTurnLock(owner, async () => {
      const saved = await deps.store.appendMessage(owner, {
        role: 'event',
        title: event.title,
        text: event.text,
        source: { kind: 'worker', workerChatId: event.chatId },
        links: [{ label: 'View task', url: `${deps.publicOrigin.replace(/\/+$/, '')}${internalAgentPath(event.chatId)}`, internalPath: internalAgentPath(event.chatId) }],
      });
      scheduleAutoCompaction(owner);
      return saved;
    });
  }

  const channelPort: PersonalAgentChannelPort = {
    async getAssistantName(owner: PersonalAgentOwner): Promise<string> {
      const profile = await deps.store.getProfile(owner);
      return profile.name?.trim() || DEFAULT_PERSONAL_AGENT_NAME;
    },
    async handleChannelTurn(
      owner: PersonalAgentOwner,
      input: PersonalAgentChannelTurnInput,
    ): Promise<PersonalAgentChannelTurnResult> {
      if (input.dryRun) {
        const profile = await deps.store.getProfile(owner);
        const assistantName = profile.name?.trim() || DEFAULT_PERSONAL_AGENT_NAME;
        const isZh = isZhText(input.text);
        return {
          title: `${assistantName} · Dry Run`,
          text: isZh
            ? `[Dry Run] 将由 ${assistantName} 处理来自 ${input.channelName || input.platform} 的消息（未写入存档、未提取记忆、未调用模型或执行工具）。\n\n消息：${input.text.slice(0, 300)}`
            : `[Dry Run] ${assistantName} would handle this message from ${input.channelName || input.platform} (no archive write, memory extraction, model call, or tool execution).\n\nPrompt: ${input.text.slice(0, 300)}`,
          links: [],
          actions: [],
          activeWorkerChatId: profile.activeWorkerChatId ?? null,
          command: input.command,
        };
      }
      const res = await handleTurn(
        owner,
        {
          text: input.text,
          model: input.defaultModel,
          paidGenerationPolicy: input.paidGenerationPolicy,
        },
        {
          kind: 'channel',
          platform: input.platform,
          channelId: input.channelId,
          channelName: input.channelName,
          senderName: input.senderName,
        },
        {
          command: input.command,
          commandArgs: input.commandArgs,
          channelId: input.channelId,
          attachments: input.attachments,
          allowWebDeploy: input.allowWebDeploy,
          requireDeployApproval: input.requireDeployApproval,
          waitForResult: input.waitForResult,
          onProgress: input.onProgress,
          onAsyncResult: input.onAsyncResult,
          signal: input.signal,
        },
      );
      return {
        title: res.assistantMessage.title,
        text: absolutizeAssetLinksInText(res.assistantMessage.text),
        links: res.assistantMessage.links ?? [],
        ...(res.assistantMessage.artifacts && res.assistantMessage.artifacts.length > 0
          ? { artifacts: res.assistantMessage.artifacts }
          : {}),
        actions: res.assistantMessage.actions ?? [],
        activeWorkerChatId: res.assistantMessage.activeWorkerChatId ?? null,
        workerResult: res.workerResult,
        command: res.command,
        ...(res.dispatchedBackground ? { dispatchedBackground: true } : {}),
      };
    },
  };

  return {
    getState: (owner: PersonalAgentOwner, opts?: PersonalAgentStateLocaleOption) =>
      buildState(owner, { locked: false, locale: opts?.locale }),
    async updateProfile(
      owner: PersonalAgentOwner,
      patch: PersonalAgentProfilePatchInput,
      opts?: PersonalAgentStateLocaleOption,
    ) {
      return withOwnerTurnLock(owner, async () => {
        await deps.store.updateProfile(owner, patch);
        return buildState(owner, { locked: true, locale: opts?.locale });
      });
    },
    handleTurn,
    listSessions: (owner: PersonalAgentOwner) => deps.sessions.listSessions(owner),
    listActivities: (owner: PersonalAgentOwner) => deps.store.listActivities(owner),
    listMessagesPage: (
      owner: PersonalAgentOwner,
      opts?: { beforeId?: string; afterId?: string; limit?: number },
    ) => deps.store.listMessagesPage(owner, opts),
    listMessagesAround: (owner: PersonalAgentOwner, messageId: string, radius?: number) =>
      deps.store.listMessagesAround(owner, messageId, radius),
    searchMessages: (owner: PersonalAgentOwner, opts: PersonalAgentHistorySearchOptions) =>
      deps.store.searchMessages(owner, opts),
    async listCompactions(owner: PersonalAgentOwner) {
      const [compactions, profile, counts] = await Promise.all([
        deps.store.listCompactions(owner),
        deps.store.getProfile(owner),
        deps.store.countMessages(owner),
      ]);
      const { compactedCount, uncompacted } = await deps.store.listUncompactedMessages(
        owner,
        profile.compactedThroughMessageId,
        200,
      );
      const contextStatus: PersonalAgentContextStatus = {
        totalMessages: counts.total,
        archivedMessages: counts.archived,
        activeWindowMessages: Math.min(counts.total, DEFAULT_STATE_MESSAGE_PAGE_SIZE),
        uncompactedMessages: uncompacted.length,
        compactedThroughMessageId: profile.compactedThroughMessageId ?? null,
        compactedMessageCount: Math.max(profile.compactedMessageCount ?? 0, compactedCount),
        compactionCount: profile.compactionCount ?? compactions.length,
        lastCompactedAt: profile.lastCompactedAt ?? compactions.at(-1)?.createdAt ?? null,
        hasMoreOlderMessages: counts.total > DEFAULT_STATE_MESSAGE_PAGE_SIZE,
        estimatedActiveTokens: estimateTokens((profile.compactedDigest ?? '') + '\n' + uncompacted.slice(-28).map((m) => m.text).join('\n')),
        latestCompaction: compactions.at(-1) ?? null,
      };
      return {
        compactions,
        compactedDigest: profile.compactedDigest,
        contextStatus,
      };
    },
    async deleteMessage(
      owner: PersonalAgentOwner,
      messageId: string,
      actorSource: PersonalAgentRuntimeAuditEvent['actorSource'] = 'web',
      opts?: PersonalAgentStateLocaleOption,
    ) {
      const cleanId = validateMessageId(messageId);
      return withOwnerTurnLock(owner, async () => {
        const deleted = await deps.store.deleteMessage(owner, cleanId);
        if (!deleted) {
          throw new CloudError('NOT_FOUND', 'Message not found.', { status: 404 });
        }
        await appendAuditBestEffort(owner, {
          action: 'message.delete',
          actorSource,
          targetId: cleanId,
          outcome: 'allowed',
        });
        return buildState(owner, { locked: true, locale: opts?.locale });
      });
    },
    /**
     * Soft-deletes archived messages older than the retention window (default 90 days),
     * repairs the owner's compaction watermark & count, and emits `archive.ttl_purge`.
     */
    async purgeExpiredArchive(
      owner: PersonalAgentOwner,
      opts?: {
        retentionDays?: number;
        now?: Date;
        actorSource?: PersonalAgentRuntimeAuditEvent['actorSource'];
      },
    ): Promise<{ purgedCount: number; cutoffIso: string; retentionDays: number }> {
      const retentionDays = Math.max(1, Math.floor(opts?.retentionDays ?? defaultRetentionDays));
      const now = opts?.now ?? new Date();
      const cutoffIso = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
      return withOwnerTurnLock(owner, async () => {
        const purgedCount = deps.store.purgeExpiredMessages
          ? await deps.store.purgeExpiredMessages(owner, cutoffIso)
          : 0;
        await appendAuditBestEffort(owner, {
          action: 'archive.ttl_purge',
          actorSource: opts?.actorSource ?? 'system',
          outcome: 'allowed',
          detail: {
            retentionDays,
            cutoffIso,
            purgedCount,
          },
        });
        return { purgedCount, cutoffIso, retentionDays };
      });
    },
    async exportMessages(
      owner: PersonalAgentOwner,
      opts?: PersonalAgentExportOptions & {
        redactSecrets?: boolean;
        actorSource?: PersonalAgentRuntimeAuditEvent['actorSource'];
      },
    ): Promise<PersonalAgentExportResult> {
      // Cloud mode unconditionally enforces secret redaction regardless of caller flags.
      const shouldRedact = cloudMode ? true : opts?.redactSecrets !== false;
      const exported = await deps.store.exportMessages(owner, opts);
      let redactedTotal = 0;
      const redactedKinds = new Set<string>();
      const messages = shouldRedact
        ? exported.messages.map((msg) => {
            const res = redactMessageForExport(msg);
            redactedTotal += res.redactedCount;
            for (const k of res.kinds) redactedKinds.add(k);
            return res.message;
          })
        : exported.messages;

      await appendAuditBestEffort(owner, {
        action: 'archive.export',
        actorSource: opts?.actorSource ?? 'web',
        outcome: redactedTotal > 0 ? 'redacted' : 'allowed',
        detail: {
          returnedCount: messages.length,
          totalMessages: exported.totalMessages,
          redactedSecrets: shouldRedact,
          redactedCount: redactedTotal,
          ...(opts?.platform ? { platform: opts.platform } : {}),
        },
      });
      if (redactedTotal > 0) {
        await appendAuditBestEffort(owner, {
          action: 'security.secret_redacted',
          actorSource: 'system',
          outcome: 'redacted',
          detail: { surface: 'export', count: redactedTotal, kinds: [...redactedKinds] },
        });
      }

      return {
        exportedAt: new Date().toISOString(),
        totalMessages: exported.totalMessages,
        returnedCount: messages.length,
        hasMore: exported.hasMore,
        nextAfterMessageId: exported.nextAfterMessageId,
        redactedSecrets: shouldRedact,
        messages,
      };
    },
    listAuditLogs: (owner: PersonalAgentOwner, limit?: number) => deps.store.listAuditLogs(owner, limit),
    recordAuditEvent: (
      owner: PersonalAgentOwner,
      entry: Omit<PersonalAgentRuntimeAuditEvent, 'id' | 'createdAt'>,
    ) => appendAuditBestEffort(owner, entry),
    compactNow,
    waitForIdleCompactions,
    inspectSession: (owner: PersonalAgentOwner, chatId: string) => deps.sessions.inspectSession(owner, chatId),
    runSessionAction,
    async listMemories(owner: PersonalAgentOwner) {
      const memories = await deps.store.listMemories(owner);
      return { memories, limits: computePersonalAgentMemoryLimits(memories) };
    },
    async upsertMemory(
      owner: PersonalAgentOwner,
      input: { scope: PersonalAgentMemoryScope; key: string; content: string },
      opts?: PersonalAgentStateLocaleOption,
    ) {
      return withOwnerTurnLock(owner, async () => {
        const scrubbed = redactSensitiveSecrets(input.content);
        const saved = await deps.store.upsertMemory(owner, { ...input, content: scrubbed.text });
        await appendAuditBestEffort(owner, {
          action: 'memory.upsert',
          actorSource: 'web',
          targetId: saved.id,
          outcome: scrubbed.redactedCount > 0 ? 'redacted' : 'allowed',
          detail: { scope: saved.scope, key: saved.key },
        });
        if (scrubbed.redactedCount > 0) {
          await appendAuditBestEffort(owner, {
            action: 'security.secret_redacted',
            actorSource: 'system',
            targetId: saved.id,
            outcome: 'redacted',
            detail: { surface: 'memory', kinds: scrubbed.kinds, count: scrubbed.redactedCount },
          });
        }
        return buildState(owner, { locked: true, locale: opts?.locale });
      });
    },
    async deleteMemory(
      owner: PersonalAgentOwner,
      idOrKey: string,
      opts?: PersonalAgentStateLocaleOption,
    ) {
      return withOwnerTurnLock(owner, async () => {
        const deleted = await deps.store.deleteMemory(owner, idOrKey);
        if (deleted) {
          await appendAuditBestEffort(owner, {
            action: 'memory.delete',
            actorSource: 'web',
            targetId: idOrKey.slice(0, 80),
            outcome: 'allowed',
          });
        }
        return buildState(owner, { locked: true, locale: opts?.locale });
      });
    },
    listSchedules: (owner: PersonalAgentOwner) => deps.store.listSchedules(owner),
    async createSchedule(
      owner: PersonalAgentOwner,
      input: PersonalAgentScheduleCreateInput,
      opts?: PersonalAgentStateLocaleOption,
    ) {
      return withOwnerTurnLock(owner, async () => {
        const preset = input.presetId
          ? RECOMMENDED_SCHEDULE_PRESETS.find((p) => p.id === input.presetId)
          : undefined;
        if (input.presetId && !preset) {
          throw new CloudError('NOT_FOUND', 'Recommended preset not found.', { status: 404 });
        }
        const cadence = preset?.cadence ?? input.cadence ?? 'daily';
        const title = (preset?.title ?? input.title ?? '').trim();
        const prompt = (preset?.prompt ?? input.prompt ?? title).trim();
        if (!title || !prompt) {
          throw new CloudError('INVALID_ARGUMENT', 'Title and instructions are required.', { status: 400 });
        }
        const created = await deps.store.createSchedule(owner, {
          presetId: preset?.id,
          title,
          description: (preset?.description ?? input.description ?? '').trim(),
          prompt,
          kind: preset?.kind ?? input.kind ?? 'briefing',
          cadence,
          scheduleLabel: (preset?.scheduleLabel ?? input.scheduleLabel ?? formatScheduleLabel(cadence)).trim(),
          status: 'active',
          targetPlatform: input.targetPlatform,
          nextRunAt: computeNextRunAt(cadence, new Date(), true),
        });
        await deps.store.upsertActivity(owner, {
          kind: 'schedule',
          title: `Scheduled: ${created.title}`,
          summary: created.scheduleLabel,
          status: 'completed',
        });
        return buildState(owner, { locked: true, locale: opts?.locale });
      });
    },
    async updateSchedule(
      owner: PersonalAgentOwner,
      id: string,
      patch: PersonalAgentSchedulePatchInput,
      opts?: PersonalAgentStateLocaleOption,
    ) {
      return withOwnerTurnLock(owner, async () => {
        const nextRunAt = patch.status === 'active' && patch.cadence
          ? computeNextRunAt(patch.cadence, new Date(), true)
          : patch.cadence
            ? computeNextRunAt(patch.cadence, new Date(), true)
            : undefined;
        const updated = await deps.store.updateSchedule(owner, id, {
          ...patch,
          ...(patch.cadence && !patch.scheduleLabel ? { scheduleLabel: formatScheduleLabel(patch.cadence) } : {}),
          ...(nextRunAt !== undefined ? { nextRunAt } : {}),
        });
        if (!updated) {
          throw new CloudError('NOT_FOUND', 'Scheduled task not found.', { status: 404 });
        }
        return buildState(owner, { locked: true, locale: opts?.locale });
      });
    },
    async deleteSchedule(
      owner: PersonalAgentOwner,
      id: string,
      opts?: PersonalAgentStateLocaleOption,
    ) {
      return withOwnerTurnLock(owner, async () => {
        await deps.store.deleteSchedule(owner, id);
        return buildState(owner, { locked: true, locale: opts?.locale });
      });
    },
    async runScheduleNow(
      owner: PersonalAgentOwner,
      id: string,
      opts?: PersonalAgentStateLocaleOption,
    ) {
      return withOwnerTurnLock(owner, async () => {
        const schedules = await deps.store.listSchedules(owner);
        const target = schedules.find((s) => s.id === id);
        if (!target) {
          throw new CloudError('NOT_FOUND', 'Scheduled task not found.', { status: 404 });
        }
        await executeScheduleLocked(owner, target);
        return buildState(owner, { locked: true, locale: opts?.locale });
      });
    },
    async recordBriefFeedback(
      owner: PersonalAgentOwner,
      briefId: string,
      feedback: PersonalAgentBriefFeedback,
      opts?: PersonalAgentStateLocaleOption,
    ) {
      return withOwnerTurnLock(owner, async () => {
        await deps.store.recordBriefFeedback(owner, briefId, feedback);
        return buildState(owner, { locked: true, locale: opts?.locale });
      });
    },
    async toggleMessageReaction(
      owner: PersonalAgentOwner,
      messageId: string,
      emoji: string,
      opts?: PersonalAgentStateLocaleOption,
    ) {
      return withOwnerTurnLock(owner, async () => {
        const updated = await deps.store.toggleMessageReaction(owner, messageId, emoji, 'user');
        if (!updated) {
          throw new CloudError('NOT_FOUND', 'Message not found.', { status: 404 });
        }
        return buildState(owner, { locked: true, locale: opts?.locale });
      });
    },
    async tickDueSchedules(owner: PersonalAgentOwner, now: Date = new Date()) {
      return withOwnerTurnLock(owner, async () => {
        const profile = await deps.store.getProfile(owner);
        if (profile.paused || profile.proactivePushEnabled === false) return 0;
        const schedules = await deps.store.listSchedules(owner);
        let ran = 0;
        for (const s of schedules) {
          if (s.status !== 'active' || !s.nextRunAt) continue;
          if (Date.parse(s.nextRunAt) <= now.getTime()) {
            await executeScheduleLocked(owner, s);
            ran += 1;
          }
        }
        return ran;
      });
    },
    /**
     * Disabled by default in cloud mode (`cloudMode=true` or `schedulerSupported=false`)
     * to prevent duplicate schedule execution across multi-replica deployments.
     */
    startScheduler(owner: PersonalAgentOwner, tickMs = 30_000) {
      if (cloudMode || !schedulerSupported) return;
      if (scheduler) return;
      scheduler = createPersonalAgentScheduler({
        tickMs,
        onTick: async () => {
          await withOwnerTurnLock(owner, async () => {
            const profile = await deps.store.getProfile(owner);
            if (profile.paused || profile.proactivePushEnabled === false) return;
            const schedules = await deps.store.listSchedules(owner);
            const nowMs = Date.now();
            for (const s of schedules) {
              if (s.status !== 'active' || !s.nextRunAt) continue;
              if (Date.parse(s.nextRunAt) <= nowMs) {
                await executeScheduleLocked(owner, s);
              }
            }
          });
        },
      });
      scheduler.start();
    },
    stopScheduler() {
      scheduler?.stop();
      scheduler = null;
    },
    isSchedulerRunning(): boolean {
      return Boolean(scheduler);
    },
    ingestWorkerEvent,
    channelPort,
  };
}

export type PersonalAgentRuntime = ReturnType<typeof createPersonalAgentRuntime>;
