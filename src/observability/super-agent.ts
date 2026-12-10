/**
 * How Super Agent turns are reported to Prometheus, Lens and the API log (OPEND-6849).
 *
 * A turn runs in the background after `POST /turn` has answered, so a failed, timed-out or lost turn never reaches
 * the API's error handler. The conversation service reports each ended turn here instead: every ended turn is
 * counted once, and a turn that did not complete, or a conversation save that failed, is captured by Lens inside its
 * own span (so it appears in the turn request's trace) and written to the API log with the conversation, turn, Pilot
 * session and trace IDs.
 *
 * The api app binds its Lens client and logger at start-up. Without a binding (local Studio, tests) only the counters
 * are kept. Reports carry IDs, closed codes and the failure text the person already sees, redacted by the caller; they
 * never carry the person's message, attachments, tokens or cookies.
 */
import type { NodeLensClient } from '@powerformer/lens/node';
import type { Logger } from '../infra/logger.ts';
import {
  normalizeSuperAgentTurnReason,
  normalizeSuperAgentTurnStudio,
  recordSuperAgentConversationSaveFailure,
  recordSuperAgentTurn,
  type SuperAgentTurnOutcome,
  type SuperAgentTurnReason,
} from './metrics.ts';

export interface SuperAgentObservabilityBinding {
  readonly lens: Pick<NodeLensClient, 'captureError' | 'startSpan'>;
  readonly logger: Pick<Logger, 'error'>;
}

let binding: SuperAgentObservabilityBinding | null = null;

/** Binds the api app's Lens client and logger; returns a function that removes this binding. */
export function bindSuperAgentObservability(next: SuperAgentObservabilityBinding): () => void {
  binding = next;
  return () => {
    if (binding === next) binding = null;
  };
}

/** Longest failure text kept in a report. */
const MAX_MESSAGE_CHARS = 500;
const ID_PATTERN = /^[\w.:@/-]{1,256}$/;
const LABEL_PATTERN = /^[a-z0-9_-]{1,64}$/;
/** Used when the caller's context could not be built: the report keeps its labels and drops the IDs. */
const NO_CONTEXT: SuperAgentTurnContext = { chatId: '' };

/** What the conversation service knows about how a turn ended. */
export interface SuperAgentTurnEnd {
  /** The state the turn was stopped with (`idle` when it finished). */
  readonly state: string;
  /** Whether the turn ended with an error the person sees. */
  readonly failed: boolean;
  /** The Super Agent error code of that error. */
  readonly errorCode?: string;
  /** The per-turn time limit stopped it. */
  readonly turnLimitReached?: boolean;
  /** Pilot did not start the input before its queue deadline. */
  readonly queueTimeout?: boolean;
  /** Pilot no longer had the input. */
  readonly turnLost?: boolean;
  /**
   * The end of the turn could not be stored. The store still holds the turn as running, so it is counted when the
   * next request picks it up and ends it; the failed save itself is counted and captured where it failed.
   */
  readonly endNotSaved?: boolean;
}

/** The outcome and reason labels of an ended turn; both are always from their fixed sets. */
export function classifySuperAgentTurnEnd(end: SuperAgentTurnEnd): {
  outcome: SuperAgentTurnOutcome;
  reason: SuperAgentTurnReason;
} {
  if (!end.failed) {
    if (end.state === 'idle') return { outcome: 'completed', reason: 'none' };
    if (end.state === 'cancelled') return { outcome: 'cancelled', reason: 'none' };
    return { outcome: 'failed', reason: 'other' };
  }
  const code = (end.errorCode ?? '').trim().toLowerCase();
  if (end.turnLimitReached) return { outcome: 'timeout', reason: 'turn_limit' };
  if (end.queueTimeout) return { outcome: 'timeout', reason: 'queue_timeout' };
  if (code === 'timeout') return { outcome: 'timeout', reason: 'timeout' };
  if (end.turnLost) return { outcome: 'lost', reason: 'turn_lost' };
  if (code === 'interrupted') return { outcome: 'lost', reason: 'interrupted' };
  return { outcome: 'failed', reason: normalizeSuperAgentTurnReason(code) };
}

/** The IDs and closed labels a turn report carries. */
export interface SuperAgentTurnContext {
  readonly chatId: string;
  /** The turn's tracking ID, as in `tracking_turn_runs` and the turn events. */
  readonly turnId?: string;
  /** The Pilot input request ID, `og-turn:<chat>:<turn request>`. */
  readonly pilotInputId?: string;
  readonly pilotSessionId?: string;
  /** The tracking trace ID recorded when the turn started; kept for turns picked up without a request. */
  readonly trackingTraceId?: string;
  readonly runtime?: string;
  readonly studio?: string;
}

export interface SuperAgentFailureDetail {
  readonly errorCode?: string;
  readonly errorDomain?: string;
  readonly errorDetail?: string;
  readonly errorSignature?: string;
  /** The failure text the person sees, already redacted by the caller. */
  readonly message?: string;
  /** The original error, used only for its stack frames. */
  readonly cause?: unknown;
}

/**
 * A report input given as a value, or as a function the report calls inside its own guard, so that building the input
 * can never change how a turn ends.
 */
export type SuperAgentReportInput<T> = T | (() => T);

function resolveInput<T extends object>(value: SuperAgentReportInput<T> | undefined, fallback: T): T {
  try {
    return (typeof value === 'function' ? value() : value) ?? fallback;
  } catch {
    return fallback;
  }
}

function safeId(value: string | undefined): string | undefined {
  return typeof value === 'string' && ID_PATTERN.test(value) ? value : undefined;
}

function safeLabel(value: string | undefined): string | undefined {
  const lower = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return LABEL_PATTERN.test(lower) ? lower : undefined;
}

function contextFields(context: SuperAgentTurnContext): Record<string, string> {
  const fields: Record<string, string | undefined> = {
    chatId: safeId(context.chatId),
    turnId: safeId(context.turnId),
    pilotInputId: safeId(context.pilotInputId),
    pilotSessionId: safeId(context.pilotSessionId),
    trackingTraceId: safeId(context.trackingTraceId),
    runtime: safeLabel(context.runtime),
    studio: normalizeSuperAgentTurnStudio(context.studio),
  };
  return Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

function detailFields(detail: SuperAgentFailureDetail): Record<string, string> {
  const fields: Record<string, string | undefined> = {
    errorCode: safeLabel(detail.errorCode),
    errorDomain: safeLabel(detail.errorDomain),
    errorDetail: safeLabel(detail.errorDetail),
    errorSignature: safeLabel(detail.errorSignature),
  };
  return Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/** An error carrying only the redacted failure text and, when there is one, the original stack frames. */
function failureError(name: string, message: string | undefined, cause: unknown): Error {
  const text = (message ?? '').slice(0, MAX_MESSAGE_CHARS) || name;
  const error = new Error(text);
  error.name = name;
  const frames = cause instanceof Error && typeof cause.stack === 'string'
    ? cause.stack.split('\n').filter(line => /^\s+at\s/.test(line))
    : [];
  if (frames.length) error.stack = [`${name}: ${text}`, ...frames].join('\n');
  return error;
}

function capture(
  event: 'super_agent_turn_failed' | 'super_agent_turn_save_failed',
  logMessage: string,
  labels: { outcome: string; reason: string },
  context: SuperAgentTurnContext,
  detail: SuperAgentFailureDetail,
  extra: Record<string, unknown> = {},
): void {
  const target = binding;
  if (!target) return;
  try {
    const ids = contextFields(context);
    const codes = detailFields(detail);
    const error = failureError(
      event === 'super_agent_turn_failed' ? 'SuperAgentTurnFailure' : 'SuperAgentTurnSaveFailure',
      detail.message,
      detail.cause,
    );
    // A span of its own: the turn request's span has usually ended by now, and Lens ignores errors on ended spans.
    target.lens.startSpan(`super_agent.${event}`, span => {
      span.setAttributes({ 'super_agent.outcome': labels.outcome, 'super_agent.reason': labels.reason, 'super_agent.studio': ids.studio });
      span.setStatus(2, labels.reason);
      target.lens.captureError(error, {
        feature: 'super_agent',
        area: event,
        level: 'error',
        tags: { outcome: labels.outcome, reason: labels.reason, studio: ids.studio, ...(ids.runtime ? { runtime: ids.runtime } : {}) },
        extra: { ...ids, ...codes, ...extra },
      });
      target.logger.error(logMessage, {
        event,
        ...ids,
        outcome: labels.outcome,
        reason: labels.reason,
        ...codes,
        ...extra,
        errorMessage: error.message,
      });
    });
  } catch {
    // Reporting must never change how a turn ends.
  }
}

/**
 * Reports an ended turn: counts it, and captures and logs it when it did not complete. A turn whose end could not be
 * saved is left to the request that picks it up and ends it, so it is counted once, with how it really ended; the
 * failed save was already counted and captured.
 */
export function reportSuperAgentTurnEnd(input: {
  readonly end: SuperAgentTurnEnd;
  readonly context: SuperAgentReportInput<SuperAgentTurnContext>;
  readonly durationMs: number;
  readonly detail?: SuperAgentReportInput<SuperAgentFailureDetail>;
}): void {
  if (input.end.endNotSaved) return;
  try {
    const labels = classifySuperAgentTurnEnd(input.end);
    const context = resolveInput(input.context, NO_CONTEXT);
    const durationMs = Number.isFinite(input.durationMs) ? Math.max(0, Math.round(input.durationMs)) : 0;
    recordSuperAgentTurn({
      studio: context.studio,
      outcome: labels.outcome,
      reason: labels.reason,
      durationSeconds: durationMs / 1000,
    });
    if (labels.outcome === 'completed' || labels.outcome === 'cancelled') return;
    capture('super_agent_turn_failed', 'Super Agent turn failed', labels, context, resolveInput(input.detail, {}), { durationMs });
  } catch {
    // Reporting must never change how a turn ends.
  }
}

/** Counts, captures and logs a conversation save that failed after its retries while a turn was running or ending. */
export function reportSuperAgentTurnSaveFailure(input: {
  readonly context: SuperAgentReportInput<SuperAgentTurnContext>;
  readonly conflict: boolean;
  readonly attempts: number;
  readonly detail?: SuperAgentReportInput<SuperAgentFailureDetail>;
}): void {
  try {
    const context = resolveInput(input.context, NO_CONTEXT);
    recordSuperAgentConversationSaveFailure({ studio: context.studio, conflict: input.conflict });
    if (!binding) return;
    capture(
      'super_agent_turn_save_failed',
      'Super Agent conversation save failed',
      { outcome: 'failed', reason: input.conflict ? 'save_conflict' : 'save_failed' },
      context,
      resolveInput(input.detail, {}),
      { conflict: input.conflict, attempts: Number.isFinite(input.attempts) ? Math.max(0, Math.round(input.attempts)) : 0 },
    );
  } catch {
    // Reporting must never change how a turn ends.
  }
}
