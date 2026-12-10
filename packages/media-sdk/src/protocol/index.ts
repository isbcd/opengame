/**
 * Shared full-stack wire protocol between `@opendesignai/media-sdk/server` (BFF handler),
 * `@opendesignai/media-sdk/browser` (framework-agnostic frontend controllers), and
 * `@opendesignai/media-sdk/react` (React hooks).
 *
 * Strictly runtime-agnostic (zero `node:*` imports).
 */

import type { NormalizedMediaModel } from '../capabilities/types.ts';
import {
  classifyMediaErrorCategory,
  isMediaSdkError,
  redactSecrets,
  type MediaErrorCategory,
  type MediaValidationIssue,
} from '../errors.ts';
import type { MediaModality, MediaSpeechVoice, VideoImageRole } from '../types.ts';

export type MediaUiAction =
  | 'none'
  | 'sign_in'
  | 'topup'
  | 'upgrade'
  | 'concurrency_limit'
  | 'edit_input'
  | 'wait_and_retry'
  | 'retry'
  | 'recover_delivery';

export type MediaFrontendError = {
  readonly code: string;
  readonly category: MediaErrorCategory;
  readonly uiAction: MediaUiAction;
  readonly message: string;
  readonly status?: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly invalidParam?: string;
  readonly invalidReason?: string;
  readonly issues?: readonly MediaValidationIssue[];
  readonly taskId?: string;
};

export type MediaFrontendCatalogResponse = {
  readonly models: readonly NormalizedMediaModel[];
  readonly status: 'ok' | 'filter_empty' | 'no_entitlement';
  readonly stale?: boolean;
  readonly fetchedAt?: string;
};

export type MediaFrontendVoicesResponse = {
  readonly voices: readonly MediaSpeechVoice[];
  readonly model?: string;
};

export type MediaFrontendEstimateRequest = {
  readonly model: string;
  readonly operation?: 'generations' | 'edits';
  readonly taskOperation?: string;
  readonly mode?: 'exact' | 'range';
  readonly size?: string;
  readonly resolution?: string;
  readonly ratio?: string;
  readonly duration?: number;
  readonly inputImages?: number;
  readonly hasVideoInput?: boolean;
  readonly audio?: string;
  readonly quality?: string;
  readonly webSearch?: boolean;
  readonly highThinking?: boolean;
  readonly inputCharacters?: number;
  readonly audioDurationMillis?: number;
};

export type MediaFrontendEstimateResponse = {
  readonly credits: number;
  readonly exact: boolean;
  readonly isEstimate: boolean;
  readonly range?: boolean;
};

export type MediaFrontendUploadResponse = {
  readonly assetId: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly filename?: string;
};

export type MediaFrontendReferenceInput = {
  readonly assetId: string;
  readonly kind?: 'image' | 'video' | 'audio';
  readonly role?: VideoImageRole;
};

export type MediaFrontendSubmitRequest = {
  readonly modality: MediaModality;
  readonly model: string;
  readonly prompt?: string;
  readonly operation?: string;
  readonly voice?: string;
  readonly audioKind?: 'speech' | 'music' | 'sfx';
  readonly parameters?: Record<string, unknown>;
  readonly references?: readonly MediaFrontendReferenceInput[];
  readonly maskAssetId?: string;
  readonly idempotencyKey?: string;
  readonly metadata?: Record<string, unknown>;
};

export type MediaFrontendOutputItem = {
  readonly index: number;
  readonly kind: 'image' | 'video' | 'audio' | '3d' | 'world' | 'binary';
  readonly artifactKey?: string;
  readonly assetId?: string;
  readonly mimeType?: string;
  readonly contentUrl: string;
  readonly lastFrameUrl?: string;
  readonly filename?: string;
  readonly metadata?: Record<string, unknown>;
};

export type MediaFrontendCancelResponse = {
  readonly taskId: string;
  readonly modality: MediaModality;
  readonly status: 'cancelled';
  /** True when the upstream AMR API (or host cancel hook) confirmed cancellation remotely. */
  readonly remoteCancelled: boolean;
};

export type MediaFrontendTaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export type MediaFrontendTaskSnapshot = {
  readonly taskId: string;
  readonly modality: MediaModality;
  readonly model: string;
  readonly status: MediaFrontendTaskStatus;
  readonly rawStatus?: string;
  readonly idempotencyKey?: string;
  readonly requestId?: string;
  readonly outputs: readonly MediaFrontendOutputItem[];
  readonly error?: MediaFrontendError;
  readonly delivered?: unknown;
  readonly result?: Record<string, unknown>;
};

const SIGN_IN_CODES: ReadonlySet<string> = new Set([
  'unauthorized',
  'untrusted_caller',
  'invalid_token',
  'token_expired',
  'authentication_required',
  'auth_required',
  'missing_credentials',
]);

const TOPUP_CODES: ReadonlySet<string> = new Set([
  'insufficient_credits',
  'quota_exceeded',
  'credits_exhausted',
  'billing_past_due',
  'subscription_past_due',
  'payment_method_required',
  'payment_required',
  'balance_insufficient',
  'insufficient_balance',
  'balance_low',
]);

const UPGRADE_CODES: ReadonlySet<string> = new Set([
  'account_not_entitled',
  'plan_not_entitled',
  'tier_model_not_entitled',
  'tier_request_kind_not_entitled',
  'model_not_entitled',
  'model_access_denied',
  'media_not_included',
  'media_tier_not_included',
  'plus_required',
  'plan_required',
  'plan_upgrade_required',
  'upgrade_required',
  'entitlement_required',
  'forbidden',
]);

export function classifyMediaUiAction(input: {
  readonly category?: MediaErrorCategory;
  readonly code?: string;
  readonly status?: number;
  readonly retryable?: boolean;
  readonly message?: string;
}): MediaUiAction {
  const code = input.code?.trim().toLowerCase() ?? '';
  const status = input.status;

  if (status === 401 || SIGN_IN_CODES.has(code)) {
    return 'sign_in';
  }
  if (status === 402 || TOPUP_CODES.has(code)) {
    return 'topup';
  }
  if (status === 403 || UPGRADE_CODES.has(code)) {
    return 'upgrade';
  }

  const category = input.category ?? classifyMediaErrorCategory({
    code: input.code,
    status: input.status,
    message: input.message,
  });

  switch (category) {
    case 'auth_or_billing': {
      const msg = (input.message ?? '').toLowerCase();
      if (msg.includes('credit') || msg.includes('balance') || msg.includes('quota') || msg.includes('billing')) {
        return 'topup';
      }
      if (msg.includes('sign in') || msg.includes('login') || msg.includes('token') || msg.includes('unauthorized')) {
        return 'sign_in';
      }
      return 'upgrade';
    }
    case 'user_input':
    case 'policy_blocked':
      return 'edit_input';
    case 'tenant_concurrency':
      return 'concurrency_limit';
    case 'provider_capacity':
      return 'wait_and_retry';
    case 'delivery_failed':
      return 'recover_delivery';
    case 'infra_error':
    default:
      return input.retryable === false ? 'none' : 'retry';
  }
}

function defaultHttpStatusForError(category: MediaErrorCategory, code: string): number {
  const normalized = code.toLowerCase();
  if (SIGN_IN_CODES.has(normalized)) return 401;
  if (TOPUP_CODES.has(normalized)) return 402;
  if (UPGRADE_CODES.has(normalized)) return 403;
  if (normalized === 'model_not_found' || normalized === 'not_found' || normalized === 'video_task_not_found') {
    return 404;
  }
  if (normalized === 'video_content_expired' || normalized === 'content_expired') {
    return 410;
  }
  if (normalized === 'payload_too_large' || normalized === 'upload_too_large') {
    return 413;
  }
  switch (category) {
    case 'user_input':
      return 400;
    case 'policy_blocked':
      return 422;
    case 'auth_or_billing':
      return 403;
    case 'tenant_concurrency':
      return 429;
    case 'provider_capacity':
      return 503;
    case 'delivery_failed':
      return 502;
    case 'infra_error':
    default:
      return 502;
  }
}

export function toMediaFrontendError(error: unknown): MediaFrontendError {
  if (isMediaSdkError(error)) {
    const category = error.category;
    const uiAction = classifyMediaUiAction({
      category,
      code: error.code,
      status: error.status,
      retryable: error.retryable,
      message: error.message,
    });
    return {
      code: error.code,
      category,
      uiAction,
      message: redactSecrets(error.message),
      ...(error.status !== undefined ? { status: error.status } : {}),
      retryable: error.retryable,
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
      ...(error.invalidParam ? { invalidParam: error.invalidParam } : {}),
      ...(error.invalidReason ? { invalidReason: error.invalidReason } : {}),
      ...(error.issues?.length ? { issues: error.issues } : {}),
      ...(error.taskId ? { taskId: error.taskId } : {}),
    };
  }

  if (error && typeof error === 'object' && 'code' in error && 'uiAction' in error && 'category' in error) {
    const e = error as Record<string, unknown>;
    const code = typeof e.code === 'string' && e.code ? e.code : 'unknown_error';
    const category =
      typeof e.category === 'string'
        ? (e.category as MediaErrorCategory)
        : classifyMediaErrorCategory({ code });
    const status = typeof e.status === 'number' ? e.status : undefined;
    const retryable = typeof e.retryable === 'boolean' ? e.retryable : false;
    const message = redactSecrets(typeof e.message === 'string' ? e.message : 'Media request failed');
    const uiAction =
      typeof e.uiAction === 'string'
        ? (e.uiAction as MediaUiAction)
        : classifyMediaUiAction({ category, code, status, retryable, message });
    return {
      code,
      category,
      uiAction,
      message,
      ...(status !== undefined ? { status } : {}),
      retryable,
      ...(typeof e.retryAfterMs === 'number' ? { retryAfterMs: e.retryAfterMs } : {}),
      ...(typeof e.invalidParam === 'string' ? { invalidParam: e.invalidParam } : {}),
      ...(typeof e.invalidReason === 'string' ? { invalidReason: e.invalidReason } : {}),
      ...(Array.isArray(e.issues) ? { issues: e.issues as readonly MediaValidationIssue[] } : {}),
      ...(typeof e.taskId === 'string' ? { taskId: e.taskId } : {}),
    };
  }

  const rawMessage = error instanceof Error ? error.message : String(error ?? 'Media request failed');
  const message = redactSecrets(rawMessage || 'Media request failed');
  if (error && typeof error === 'object') {
    const e = error as Record<string, unknown>;
    const rawStatus =
      typeof e.status === 'number'
        ? e.status
        : typeof e.statusCode === 'number'
          ? e.statusCode
          : undefined;
    const status = rawStatus !== undefined && rawStatus >= 400 && rawStatus < 600 ? rawStatus : undefined;
    const rawCode = typeof e.code === 'string' && e.code.trim() ? e.code.trim() : undefined;
    if (status !== undefined || rawCode !== undefined) {
      const code =
        rawCode ??
        (status === 401
          ? 'unauthorized'
          : status === 402
            ? 'insufficient_credits'
            : status === 403
              ? 'forbidden'
              : status === 404
                ? 'not_found'
                : status === 429
                  ? 'rate_limited'
                  : status && status < 500
                    ? 'invalid_request'
                    : 'internal_error');
      const category = classifyMediaErrorCategory({ code, status, message });
      const retryable =
        typeof e.retryable === 'boolean'
          ? e.retryable
          : status !== undefined
            ? status === 429 || status >= 500
            : category === 'provider_capacity' || category === 'infra_error';
      const uiAction = classifyMediaUiAction({ category, code, status, retryable, message });
      return {
        code,
        category,
        uiAction,
        message,
        ...(status !== undefined ? { status } : {}),
        retryable,
        ...(typeof e.retryAfterMs === 'number' ? { retryAfterMs: e.retryAfterMs } : {}),
      };
    }
  }
  return {
    code: 'internal_error',
    category: 'infra_error',
    uiAction: 'retry',
    message,
    retryable: true,
  };
}

export function serializeMediaFrontendError(error: unknown): {
  readonly status: number;
  readonly body: { readonly error: MediaFrontendError };
} {
  const serialized = toMediaFrontendError(error);
  const status =
    serialized.status !== undefined && serialized.status >= 400 && serialized.status < 600
      ? serialized.status
      : defaultHttpStatusForError(serialized.category, serialized.code);
  return {
    status,
    body: {
      error: {
        ...serialized,
        status,
      },
    },
  };
}

export function normalizeBasePath(basePath = '/api/media'): string {
  const trimmed = basePath.trim();
  if (!trimmed || trimmed === '/') return '';
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/, '');
}
