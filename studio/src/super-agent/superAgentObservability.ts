import { captureBrowserException } from '@openmotion/observability/browser';
import type { SuperAgentChat } from '../../../shared/super-agent';
import { superAgentErrorCodes } from '../../../tracking/tool-field-enums';

/**
 * Sentry reports for Super Agent failures the server cannot see (OPEND-6849).
 *
 * Reports carry only allowlisted identifiers and closed codes. They never include the error message,
 * prompt text, attachments, URLs, headers, cookies or tokens: the event is a synthetic `Error` whose message
 * names the failure point, every field passes a strict check or is dropped, and the event is sent with
 * `strictPrivacy`, which strips page paths, queries and breadcrumb text. The backend trace linked by
 * `traceparent` holds the details.
 */
export type SuperAgentFailurePoint =
  | 'send_failed'
  | 'stream_reconnect_exhausted'
  | 'turn_failed'
  | 'preview_load_failed'
  | 'stream_stalled';

export interface SuperAgentFailureDetails {
  readonly conversationId?: string | null;
  readonly turnId?: string | null;
  readonly requestId?: string | null;
  readonly errorCode?: string | null;
  readonly httpStatus?: number | null;
  readonly errorName?: string | null;
  /** Closed sub-step of the failure point, such as `turn` or `game_startup`. */
  readonly stage?: string | null;
  readonly engine?: string | null;
  readonly threadId?: string | null;
  readonly projectId?: string | null;
  readonly artifactId?: string | null;
  readonly waitedSeconds?: number | null;
  readonly reconnects?: number | null;
  readonly level?: 'error' | 'warning';
}

/** Identifiers: letters, digits and `_.:-`, at most 128 characters, and not shaped like a credential. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
/** Stages and engines: a short lowercase token. Anything else becomes `invalid`. */
const SAFE_TOKEN = /^[a-z][a-z0-9]{0,23}(?:[-_.][a-z0-9]{1,24}){0,4}$/;
/** Error class names, such as `TypeError`. Anything else is dropped. */
const SAFE_ERROR_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/;
const CREDENTIAL_PREFIX = /^(?:amr-|sk[-_]|pk[-_]|rk[-_]|om_pat_|gh[pousr]_|github_pat_|xox[abpr]-|AKIA|ASIA|eyJ|bearer|basic)/i;
const CREDENTIAL_WORD =
  /(?:^|[-_.:])(?:tmp|grant|token|secret|password|passwd|bearer|apikey|key|cookie|credential|signature|sig)(?=[-_.:]|$)/i;
/** Codes this module sets itself. */
const OWN_ERROR_CODES = [
  'unknown', 'turn_limit', 'network_error', 'no_progress', 'retry_budget', 'access_lost', 'startup_failed',
  'startup_timeout',
] as const;
/** Codes the Super Agent API answers with (`gateway/super-agent.ts`, `gateway/cloud/pilot/**`). */
const API_ERROR_CODES = [
  'AMR_SESSION_REQUIRED', 'APPROVAL_TIMED_OUT', 'ATTACHMENT_CHAT_MISMATCH', 'CLOUD_MODELS_UNAVAILABLE',
  'CONVERSATION_NOT_FOUND', 'CONVERSATION_SAVE_FAILED', 'FORBIDDEN', 'GAME_SELF_TEST_FAILED', 'INSUFFICIENT_QUOTA',
  'INTERNAL_ERROR', 'INVALID_ARGUMENT', 'INVALID_JSON', 'INVALID_REQUEST', 'MODEL_LOCKED', 'MODEL_NOT_ENTITLED',
  'MODEL_SWITCH_CONFLICT', 'MODEL_SWITCH_UNAVAILABLE', 'MODEL_UNAVAILABLE', 'NOT_FOUND', 'PAID_GENERATION_FORBIDDEN',
  'PAYLOAD_TOO_LARGE', 'PILOT_AUTH_FORBIDDEN', 'PILOT_AUTH_UNAVAILABLE', 'PILOT_GRANT_UNREADABLE', 'PILOT_UNAVAILABLE',
  'RATE_LIMIT', 'REQUEST_ID_CONFLICT', 'RUNTIME_NOT_AVAILABLE', 'SESSION_NOT_FOUND', 'TURN_CONTROL_UNAVAILABLE',
  'UNAUTHORIZED', 'UPLOAD_NOT_FOUND', 'UPSTREAM_REJECTED', 'UPSTREAM_UNAVAILABLE', 'WORKSPACE_FORBIDDEN',
] as const;
const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set<string>([
  ...superAgentErrorCodes,
  ...OWN_ERROR_CODES,
  ...API_ERROR_CODES,
]);
/** Reported instead of a code that is not on the lists above, so free text never becomes a tag. */
export const UNRECOGNIZED_ERROR_CODE = 'unrecognized';
const MAX_REMEMBERED_TURNS = 32;
const MAX_REPORTED_TURN_EVENTS = 256;

const FAILURE_MESSAGES: Record<SuperAgentFailurePoint, string> = {
  send_failed: 'Super Agent send failed',
  stream_reconnect_exhausted: 'Super Agent stream reconnect exhausted',
  turn_failed: 'Super Agent turn failed',
  preview_load_failed: 'Super Agent preview failed to load',
  stream_stalled: 'Super Agent stream stalled',
};

const latestTurnByConversation = new Map<string, string>();
/** Watch reports already sent, by failure point, conversation and turn; survives switching and remounting. */
const reportedTurnEvents = new Set<string>();

function looksLikeCredential(value: string): boolean {
  return CREDENTIAL_PREFIX.test(value) || CREDENTIAL_WORD.test(value);
}

function safeId(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_ID.test(value) && !looksLikeCredential(value) ? value : undefined;
}

/** A known error code, `http_<status>`, or {@link UNRECOGNIZED_ERROR_CODE}. */
function safeCode(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value !== 'string') return UNRECOGNIZED_ERROR_CODE;
  return KNOWN_ERROR_CODES.has(value) || /^http_[1-5]\d\d$/.test(value) ? value : UNRECOGNIZED_ERROR_CODE;
}

function safeToken(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  return typeof value === 'string' && SAFE_TOKEN.test(value) && !looksLikeCredential(value) ? value : 'invalid';
}

function safeErrorName(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_ERROR_NAME.test(value) && !looksLikeCredential(value) ? value : undefined;
}

function safeCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

function safeHttpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

/** The turn ID of the latest user message: Tracking v2 `turn_id` when the server set one. */
export function latestSuperAgentTurnId(chat: Pick<SuperAgentChat, 'messages'> | null | undefined): string | null {
  if (!chat) return null;
  for (let index = chat.messages.length - 1; index >= 0; index -= 1) {
    const message = chat.messages[index];
    if (message?.role === 'user') return message.trackingTurnId || message.id || null;
  }
  return null;
}

/** Remembers the turn on screen so failures reported without one (preview loads) can name it. */
export function rememberSuperAgentTurn(conversationId: string, turnId: string | null): void {
  const conversation = safeId(conversationId);
  const turn = safeId(turnId);
  if (!conversation) return;
  latestTurnByConversation.delete(conversation);
  // A turn ID that fails the checks is forgotten, so a later report cannot fall back to an older turn.
  if (!turn) return;
  latestTurnByConversation.set(conversation, turn);
  while (latestTurnByConversation.size > MAX_REMEMBERED_TURNS) {
    const oldest = latestTurnByConversation.keys().next().value;
    if (oldest === undefined) break;
    latestTurnByConversation.delete(oldest);
  }
}

/** Extracts the closed fields of a thrown error: its `code`, HTTP `status` and class name. Never its message. */
export function describeSuperAgentError(error: unknown): {
  errorCode: string;
  httpStatus?: number;
  errorName?: string;
} {
  const record = (typeof error === 'object' && error !== null ? error : {}) as {
    code?: unknown;
    status?: unknown;
    name?: unknown;
  };
  const httpStatus = safeHttpStatus(record.status);
  const errorName = safeErrorName(record.name);
  const code = safeCode(record.code);
  const errorCode = code
    ? code
    : httpStatus !== undefined
      ? `http_${httpStatus}`
      : errorName === 'TypeError'
        ? 'network_error'
        : 'unknown';
  return {
    errorCode,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(errorName ? { errorName } : {}),
  };
}

export function isSuperAgentAbort(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'AbortError';
}

/** Sends one Super Agent failure to Sentry. Returns the event ID when Sentry accepted it synchronously. */
export function reportSuperAgentFailure(
  point: SuperAgentFailurePoint,
  details: SuperAgentFailureDetails = {},
): string | undefined {
  try {
    const conversationId = safeId(details.conversationId);
    const turnId = safeId(details.turnId)
      ?? safeId(conversationId ? latestTurnByConversation.get(conversationId) : undefined);
    const errorCode = safeCode(details.errorCode) ?? 'unknown';
    const stage = safeToken(details.stage);
    const engine = safeToken(details.engine);
    const errorName = safeErrorName(details.errorName);
    const httpStatus = safeHttpStatus(details.httpStatus);
    const tags: Record<string, string> = {
      super_agent_failure: point,
      super_agent_error_code: errorCode,
      ...(stage ? { super_agent_stage: stage } : {}),
      ...(engine ? { super_agent_engine: engine } : {}),
      ...(httpStatus !== undefined ? { http_status: String(httpStatus) } : {}),
      ...(conversationId ? { conversation_id: conversationId } : {}),
      ...(turnId ? { turn_id: turnId } : {}),
    };
    const extra: Record<string, unknown> = {};
    const requestId = safeId(details.requestId);
    const threadId = safeId(details.threadId);
    const projectId = safeId(details.projectId);
    const artifactId = safeId(details.artifactId);
    const waitedSeconds = safeCount(details.waitedSeconds);
    const reconnects = safeCount(details.reconnects);
    if (requestId) extra.request_id = requestId;
    if (threadId) extra.thread_id = threadId;
    if (projectId) extra.project_id = projectId;
    if (artifactId) extra.artifact_id = artifactId;
    if (errorName) extra.error_name = errorName;
    if (waitedSeconds !== undefined) extra.waited_seconds = waitedSeconds;
    if (reconnects !== undefined) extra.reconnects = reconnects;
    const error = new Error(FAILURE_MESSAGES[point]);
    error.name = 'SuperAgentFailure';
    return captureBrowserException(error, {
      area: 'super_agent',
      tags,
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
      level: details.level ?? 'error',
      fingerprint: ['super-agent', point, errorCode],
      strictPrivacy: true,
    });
  } catch {
    // Failure reports must never break the Super Agent flow they describe.
    return undefined;
  }
}

export function resetSuperAgentObservabilityForTests(): void {
  latestTurnByConversation.clear();
  reportedTurnEvents.clear();
}

/** Records a watch report for this conversation and turn; false when it was already sent. */
function claimTurnEvent(point: SuperAgentFailurePoint, conversationId: string, turnId: string | null): boolean {
  const key = `${point}\u0000${conversationId}\u0000${turnId ?? ''}`;
  if (reportedTurnEvents.has(key)) return false;
  reportedTurnEvents.add(key);
  while (reportedTurnEvents.size > MAX_REPORTED_TURN_EVENTS) {
    const oldest = reportedTurnEvents.values().next().value;
    if (oldest === undefined) break;
    reportedTurnEvents.delete(oldest);
  }
  return true;
}

function hasTurnEvent(point: SuperAgentFailurePoint, conversationId: string, turnId: string | null): boolean {
  return reportedTurnEvents.has(`${point}\u0000${conversationId}\u0000${turnId ?? ''}`);
}

/** A turn that streams no change for this long is reported once as stalled. */
export const SUPER_AGENT_STALL_THRESHOLD_MS = 60_000;

type Timer = ReturnType<typeof setTimeout>;

/** Why the conversation stream counts as exhausted; see `subscribeSuperAgentChat`. */
export interface SuperAgentStreamExhausted {
  /** Consecutive failed connection attempts since the last delivered event. */
  readonly attempts: number;
  readonly httpStatus?: number;
  /** `retry_budget`: reopening backed off to its slowest delay. `access_lost`: the client stopped reopening. */
  readonly reason: 'retry_budget' | 'access_lost';
}

export interface SuperAgentTurnWatchOptions {
  readonly stallThresholdMs?: number;
  readonly now?: () => number;
  readonly report?: typeof reportSuperAgentFailure;
}

function progressKey(chat: SuperAgentChat): string {
  const last = chat.messages[chat.messages.length - 1];
  return [
    chat.updatedAt,
    chat.turnActivity?.updatedAt ?? '',
    chat.turnActivity?.phase ?? '',
    chat.messages.length,
    last?.id ?? '',
    last?.text.length ?? 0,
    last?.status ?? '',
    chat.artifacts.length,
    chat.approvals.length,
  ].join('|');
}

/**
 * Watches the conversation on screen: reports a turn that ends `failed` while it is watched, and a running turn
 * whose streamed state does not change for {@link SUPER_AGENT_STALL_THRESHOLD_MS}. Each report happens at most once
 * per conversation turn, across switching conversations and remounting the workspace. A conversation that was
 * already failed when it appeared is not reported.
 */
export class SuperAgentTurnWatch {
  private readonly stallThresholdMs: number;
  private readonly now: () => number;
  private readonly report: typeof reportSuperAgentFailure;
  private chat: SuperAgentChat | null = null;
  private turnId: string | null = null;
  private lastState: SuperAgentChat['state'] | null = null;
  private lastProgressKey = '';
  private lastProgressAt = 0;
  private stallTimer: Timer | null = null;
  private reconnects = 0;

  constructor(options: SuperAgentTurnWatchOptions = {}) {
    this.stallThresholdMs = options.stallThresholdMs ?? SUPER_AGENT_STALL_THRESHOLD_MS;
    this.now = options.now ?? (() => Date.now());
    this.report = options.report ?? reportSuperAgentFailure;
  }

  /** Called with every snapshot of the conversation on screen, or `null` when none is watched. */
  observe(chat: SuperAgentChat | null): void {
    if (!chat || chat.id !== this.chat?.id) {
      this.reset();
      if (!chat) return;
      this.chat = chat;
      this.lastState = chat.state;
      this.startTurn(latestSuperAgentTurnId(chat));
      // A turn that had already failed when it appeared is claimed without a report.
      if (chat.state === 'failed') claimTurnEvent('turn_failed', chat.id, this.turnId);
      this.trackProgress(chat);
      return;
    }
    const previousState = this.lastState;
    this.chat = chat;
    this.lastState = chat.state;
    const turnId = latestSuperAgentTurnId(chat);
    if (turnId !== this.turnId) this.startTurn(turnId);
    if (chat.state === 'failed' && previousState !== 'failed') this.reportTurnFailed(chat);
    this.trackProgress(chat);
  }

  /** Counts one stream error (a dropped connection the browser or the client retries) of the watched conversation. */
  noteStreamError(conversationId: string): void {
    if (this.chat?.id === conversationId) this.reconnects += 1;
  }

  /** Reports a stream of the watched conversation that the client stopped reopening or backed off to its slowest retry. */
  noteStreamExhausted(conversationId: string, info: SuperAgentStreamExhausted): void {
    const chat = this.chat;
    if (!chat || chat.id !== conversationId) return;
    if (!claimTurnEvent('stream_reconnect_exhausted', chat.id, this.turnId)) return;
    this.report('stream_reconnect_exhausted', {
      conversationId: chat.id,
      turnId: this.turnId,
      errorCode: info.reason,
      stage: chat.state,
      engine: chat.engine,
      threadId: chat.threadId,
      httpStatus: info.httpStatus ?? null,
      reconnects: Math.max(this.reconnects, info.attempts),
    });
  }

  dispose(): void {
    this.reset();
  }

  private reset(): void {
    this.clearStallTimer();
    this.chat = null;
    this.turnId = null;
    this.lastState = null;
    this.lastProgressKey = '';
    this.lastProgressAt = 0;
    this.reconnects = 0;
  }

  private startTurn(turnId: string | null): void {
    this.clearStallTimer();
    this.turnId = turnId;
    this.reconnects = 0;
    this.lastProgressKey = '';
    if (this.chat && turnId) rememberSuperAgentTurn(this.chat.id, turnId);
  }

  private reportTurnFailed(chat: SuperAgentChat): void {
    if (!claimTurnEvent('turn_failed', chat.id, this.turnId)) return;
    this.report('turn_failed', {
      conversationId: chat.id,
      turnId: this.turnId,
      errorCode: chat.errorCode ?? (chat.turnLimitReached ? 'turn_limit' : 'unknown'),
      engine: chat.engine,
      threadId: chat.threadId,
      reconnects: this.reconnects,
    });
  }

  private trackProgress(chat: SuperAgentChat): void {
    const streaming = chat.state === 'running' && chat.turnActivity?.phase !== 'waiting_approval';
    if (!streaming) {
      this.clearStallTimer();
      this.lastProgressKey = '';
      return;
    }
    const key = progressKey(chat);
    if (key === this.lastProgressKey && this.stallTimer !== null) return;
    this.lastProgressKey = key;
    this.lastProgressAt = this.now();
    if (hasTurnEvent('stream_stalled', chat.id, this.turnId)) return;
    this.clearStallTimer();
    this.stallTimer = setTimeout(() => this.onStall(), this.stallThresholdMs);
  }

  private onStall(): void {
    this.stallTimer = null;
    const chat = this.chat;
    if (!chat || chat.state !== 'running') return;
    if (!claimTurnEvent('stream_stalled', chat.id, this.turnId)) return;
    this.report('stream_stalled', {
      conversationId: chat.id,
      turnId: this.turnId,
      errorCode: 'no_progress',
      stage: chat.turnActivity?.phase ?? null,
      engine: chat.engine,
      threadId: chat.threadId,
      waitedSeconds: (this.now() - this.lastProgressAt) / 1000,
      reconnects: this.reconnects,
      level: 'warning',
    });
  }

  private clearStallTimer(): void {
    if (this.stallTimer !== null) clearTimeout(this.stallTimer);
    this.stallTimer = null;
  }
}
