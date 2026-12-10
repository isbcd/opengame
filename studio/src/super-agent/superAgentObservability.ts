import { captureBrowserException } from '@openmotion/observability/browser';
import type { SuperAgentChat } from '../../../shared/super-agent';

/**
 * Sentry reports for Super Agent failures the server cannot see (OPEND-6849).
 *
 * Reports carry only allowlisted identifiers and closed codes. They never include the error message,
 * prompt text, attachments, URLs, headers, cookies or tokens: the event is a synthetic `Error` whose message
 * names the failure point, and every field passes a strict pattern or is dropped. The backend trace linked by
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

/** Identifiers: letters, digits and `_.:-`, at most 128 characters. Anything else is dropped. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
/** Codes, names and stages: a short closed token. Anything else becomes `invalid`. */
const SAFE_CODE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const MAX_REMEMBERED_TURNS = 32;

const FAILURE_MESSAGES: Record<SuperAgentFailurePoint, string> = {
  send_failed: 'Super Agent send failed',
  stream_reconnect_exhausted: 'Super Agent stream reconnect exhausted',
  turn_failed: 'Super Agent turn failed',
  preview_load_failed: 'Super Agent preview failed to load',
  stream_stalled: 'Super Agent stream stalled',
};

const latestTurnByConversation = new Map<string, string>();

function safeId(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_ID.test(value) ? value : undefined;
}

function safeCode(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  return typeof value === 'string' && SAFE_CODE.test(value) ? value : 'invalid';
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
  if (!turnId) return;
  latestTurnByConversation.delete(conversationId);
  latestTurnByConversation.set(conversationId, turnId);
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
  const errorName = safeCode(record.name);
  const code = safeCode(record.code);
  const errorCode = code && code !== 'invalid'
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
      ?? (conversationId ? latestTurnByConversation.get(conversationId) : undefined);
    const errorCode = safeCode(details.errorCode) ?? 'unknown';
    const stage = safeCode(details.stage);
    const engine = safeCode(details.engine);
    const errorName = safeCode(details.errorName);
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
    });
  } catch {
    // Failure reports must never break the Super Agent flow they describe.
    return undefined;
  }
}

export function resetSuperAgentObservabilityForTests(): void {
  latestTurnByConversation.clear();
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
 * per turn. A conversation that was already failed when it appeared is not reported.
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
  private stallReported = false;
  private failureReportedTurn: string | null = null;
  private reconnects = 0;
  private reconnectExhaustedReported = false;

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
      this.failureReportedTurn = chat.state === 'failed' ? this.turnId : null;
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
    if (!chat || chat.id !== conversationId || this.reconnectExhaustedReported) return;
    this.reconnectExhaustedReported = true;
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
    this.stallReported = false;
    this.failureReportedTurn = null;
    this.reconnects = 0;
    this.reconnectExhaustedReported = false;
  }

  private startTurn(turnId: string | null): void {
    this.clearStallTimer();
    this.turnId = turnId;
    this.stallReported = false;
    this.reconnects = 0;
    this.reconnectExhaustedReported = false;
    this.lastProgressKey = '';
    if (this.chat && turnId) rememberSuperAgentTurn(this.chat.id, turnId);
  }

  private reportTurnFailed(chat: SuperAgentChat): void {
    if (this.failureReportedTurn !== null && this.failureReportedTurn === this.turnId) return;
    this.failureReportedTurn = this.turnId;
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
    if (this.stallReported) return;
    this.clearStallTimer();
    this.stallTimer = setTimeout(() => this.onStall(), this.stallThresholdMs);
  }

  private onStall(): void {
    this.stallTimer = null;
    const chat = this.chat;
    if (!chat || chat.state !== 'running' || this.stallReported) return;
    this.stallReported = true;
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
