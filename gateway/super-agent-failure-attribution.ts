import type { SuperAgentPilotFailure } from '../shared/super-agent.ts';
import type { SuperAgentErrorAttribution, SuperAgentFailedStage } from '../tracking/tool-fields.ts';
import type { SuperAgentErrorCode } from '../tracking/tool-field-enums.ts';
import type {
  V2FailureCategory,
  V2TurnFailureCode,
  V2TurnFailureStage,
} from '../tracking/v2/enums.ts';

export type ClassifiedV2TurnFailure = {
  stage: V2TurnFailureStage;
  code: V2TurnFailureCode;
  category: V2FailureCategory;
};

/** Attaches a structured failure code to a Pilot error string or Error without mutating existing error codes. */
export function pilotFailureWithCode(error: string | Error, code?: string): string | Error {
  if (!code) return error;
  if (typeof error === 'string') return Object.assign(new Error(error), { code });
  if ('code' in error && error.code) return error;
  return Object.assign(new Error(error.message, { cause: error }), { code });
}

/** Resolves the turn failure stage while ensuring mid-turn failures after model/tool progress are attributed to `turn`. */
export function resolveSuperAgentFailedStage(input: {
  turnOutcome: 'completed' | 'failed' | 'cancelled';
  activeStage: SuperAgentFailedStage;
  errorCode?: SuperAgentErrorCode;
  turnToolCallCount: number;
  turnChangedFileCount: number;
  capturedTurnMessages: readonly { role: string }[];
}): SuperAgentFailedStage | undefined {
  if (input.turnOutcome !== 'failed') return undefined;
  const hasTurnExecutionProgress =
    input.turnToolCallCount > 0
    || input.turnChangedFileCount > 0
    || input.capturedTurnMessages.some(m => m.role === 'assistant' || m.role === 'reasoning' || m.role === 'tool');
  const observedStage: SuperAgentFailedStage =
    hasTurnExecutionProgress
    && (input.activeStage === 'resolve'
      || input.activeStage === 'spawn'
      || input.activeStage === 'initialize'
      || input.activeStage === 'session')
      ? 'turn'
      : input.activeStage;
  if (input.errorCode === 'RUNTIME_UNAVAILABLE') {
    return observedStage === 'resolve' || observedStage === 'spawn' ? 'resolve' : observedStage;
  }
  if (input.errorCode === 'SPAWN_FAILED') {
    return observedStage === 'resolve' || observedStage === 'spawn' || observedStage === 'initialize'
      ? 'spawn'
      : observedStage;
  }
  return observedStage;
}

/** Maps turn-end attribution, Pilot reason codes, and stage into V2 failure stage/code/category dimensions. */
export function classifySuperAgentV2TurnFailure(input: {
  failedStage?: SuperAgentFailedStage;
  errorAttribution?: SuperAgentErrorAttribution;
  isTimeout: boolean;
  turnToolFailureCount: number;
  pilotFailure?: SuperAgentPilotFailure;
  pilotReason?: string;
}): ClassifiedV2TurnFailure {
  const { errorAttribution, failedStage, isTimeout, turnToolFailureCount, pilotFailure } = input;
  const rawErrCode = (errorAttribution?.error_code ?? '').toUpperCase();
  const rawErrDetail = (errorAttribution?.error_detail ?? '').toLowerCase();
  const pilotReason = (input.pilotReason ?? '').toLowerCase();
  const isRuntimeStartStage =
    failedStage === 'resolve' || failedStage === 'spawn' || failedStage === 'initialize';
  const isModelOrUpstreamFailure =
    rawErrCode === 'MODEL_ERROR'
    || (rawErrCode === 'NETWORK_ERROR' && (
      errorAttribution?.error_domain === 'external_upstream'
      || pilotReason === 'upstream_unavailable'
      || pilotReason === 'stream_error'
      || pilotReason === 'worker_retry'
      || pilotReason === 'network'
    ))
    || pilotReason === 'model_error'
    || pilotReason === 'model_not_found'
    || pilotReason === 'no_model'
    || pilotReason === 'model_unavailable'
    || pilotReason === 'unknown_model'
    || pilotReason === 'bad_request'
    || pilotReason === 'auth_failed'
    || pilotReason === 'turn_limit';

  if (errorAttribution?.error_detail === 'quota_exhausted' || errorAttribution?.error_code === 'RATE_LIMITED') {
    return {
      stage: 'model',
      code: errorAttribution.error_detail === 'quota_exhausted' ? 'insufficient_balance' : 'rate_limited',
      category: 'user',
    };
  }
  if (pilotFailure?.code === 'model_not_entitled') {
    // Pilot can reject the plan before the first progress event advances the stage.
    return { stage: 'model', code: 'entitlement_required', category: 'user' };
  }
  if (rawErrCode === 'CONTEXT_LIMIT' || rawErrDetail === 'model_context_limit') {
    return { stage: 'model', code: 'context_overflow', category: 'upstream' };
  }
  if (isTimeout || rawErrCode === 'TIMEOUT') {
    return { stage: 'timeout', code: 'timeout', category: 'infra' };
  }
  if (rawErrCode.includes('ENTITLEMENT') || rawErrCode.includes('PLAN')) {
    return { stage: 'model', code: 'entitlement_required', category: 'user' };
  }
  if (rawErrCode.includes('POLICY') || rawErrDetail.includes('safety')) {
    return { stage: 'model', code: 'policy_blocked', category: 'policy' };
  }
  if (isModelOrUpstreamFailure) {
    return { stage: 'model', code: 'model_error', category: 'upstream' };
  }
  if (
    isRuntimeStartStage
    || (failedStage !== 'turn' && failedStage !== 'finalize' && (rawErrCode === 'RUNTIME_UNAVAILABLE' || rawErrCode === 'SPAWN_FAILED'))
  ) {
    return {
      stage: 'runtime_start',
      code: rawErrCode === 'RUNTIME_UNAVAILABLE' ? 'runtime_unavailable' : 'sandbox_start_failed',
      category: 'infra',
    };
  }
  if (turnToolFailureCount > 0 && failedStage !== 'turn') {
    return { stage: 'tool', code: 'tool_execution_failed', category: 'product' };
  }
  return { stage: 'model', code: 'model_error', category: 'upstream' };
}

/** Emits a structured warning log capturing raw, Pilot, stage, and final V2 attribution fields for failed turns. */
function logSuperAgentTurnFailure(input: {
  chatId: string;
  turnId: string | null;
  engine: string;
  runtimeId: string;
  modelId: string | null;
  pilotRequestId?: string;
  pilotReason?: string;
  pilotFailureCode?: string;
  pilotTerminalCode?: string;
  errorAttribution?: SuperAgentErrorAttribution;
  activeStage: SuperAgentFailedStage;
  failedStage?: SuperAgentFailedStage;
  toolCallCount: number;
  v2Failure: ClassifiedV2TurnFailure;
  error?: string;
}): void {
  console.warn('[super-agent] Turn failed', {
    chatId: input.chatId,
    turnId: input.turnId,
    engine: input.engine,
    runtimeId: input.runtimeId,
    modelId: input.modelId,
    pilotRequestId: input.pilotRequestId ?? null,
    pilotReason: input.pilotReason ?? null,
    pilotFailureCode: input.pilotFailureCode ?? null,
    pilotTerminalCode: input.pilotTerminalCode ?? null,
    rawErrCode: input.errorAttribution?.error_code ?? null,
    errorDetail: input.errorAttribution?.error_detail ?? null,
    errorDomain: input.errorAttribution?.error_domain ?? null,
    activeStage: input.activeStage,
    failedStage: input.failedStage ?? null,
    toolCallCount: input.toolCallCount,
    v2FailureStage: input.v2Failure.stage,
    v2FailureCode: input.v2Failure.code,
    v2FailureCategory: input.v2Failure.category,
    errorSummary: input.error ? input.error.slice(0, 300) : null,
  });
}

/** Resolves stage + V2 failure attribution for a finished turn and logs structured context on failure. */
export function resolveSuperAgentTurnFailureTelemetry(input: {
  turnOutcome: 'completed' | 'failed' | 'cancelled';
  activeStage: SuperAgentFailedStage;
  turnToolCallCount: number;
  turnToolFailureCount: number;
  turnChangedFileCount: number;
  capturedTurnMessages: readonly { role: string }[];
  errorAttribution?: SuperAgentErrorAttribution;
  isTimeout: boolean;
  pilotFailure?: SuperAgentPilotFailure;
  pilotReason?: string;
  pilotTerminalCode?: string;
  chatId: string;
  turnId: string | null;
  engine: string;
  runtimeId: string;
  modelId: string | null;
  pilotRequestId?: string;
  error?: string;
}): {
  failedStage?: SuperAgentFailedStage;
  v2Outcome: 'success' | 'cancelled' | 'failure';
  v2FailureStage?: V2TurnFailureStage;
  v2FailureCode?: V2TurnFailureCode;
  v2FailureCategory?: V2FailureCategory;
} {
  const failedStage = resolveSuperAgentFailedStage({
    turnOutcome: input.turnOutcome,
    activeStage: input.activeStage,
    errorCode: input.errorAttribution?.error_code,
    turnToolCallCount: input.turnToolCallCount,
    turnChangedFileCount: input.turnChangedFileCount,
    capturedTurnMessages: input.capturedTurnMessages,
  });
  const v2Outcome =
    input.turnOutcome === 'completed' ? 'success' : input.turnOutcome === 'cancelled' ? 'cancelled' : 'failure';
  if (v2Outcome !== 'failure') return { failedStage, v2Outcome };
  const v2Failure = classifySuperAgentV2TurnFailure({
    failedStage,
    errorAttribution: input.errorAttribution,
    isTimeout: input.isTimeout,
    turnToolFailureCount: input.turnToolFailureCount,
    pilotFailure: input.pilotFailure,
    pilotReason: input.pilotReason,
  });
  logSuperAgentTurnFailure({
    chatId: input.chatId,
    turnId: input.turnId,
    engine: input.engine,
    runtimeId: input.runtimeId,
    modelId: input.modelId,
    pilotRequestId: input.pilotRequestId,
    pilotReason: input.pilotReason,
    pilotFailureCode: input.pilotFailure?.code,
    pilotTerminalCode: input.pilotTerminalCode,
    errorAttribution: input.errorAttribution,
    activeStage: input.activeStage,
    failedStage,
    toolCallCount: input.turnToolCallCount,
    v2Failure,
    error: input.error,
  });
  return {
    failedStage,
    v2Outcome,
    v2FailureStage: v2Failure.stage,
    v2FailureCode: v2Failure.code,
    v2FailureCategory: v2Failure.category,
  };
}
