/**
 * Structured, credential-safe error taxonomy for `@opendesignai/media-sdk`.
 *
 * Uses explicit fields (no parameter properties) to satisfy `erasableSyntaxOnly: true`.
 */

import type { DeliveryRecord, RemoteTaskOutput } from './types.ts';

export type MediaErrorSource = 'local' | 'api' | 'storage' | 'download' | 'delivery' | 'provider';
export type MediaSdkErrorSource = MediaErrorSource;

export type MediaErrorCategory =
  | 'tenant_concurrency'
  | 'provider_capacity'
  | 'user_input'
  | 'policy_blocked'
  | 'auth_or_billing'
  | 'delivery_failed'
  | 'infra_error';

export type MediaErrorClassificationInput = {
  readonly code?: string;
  readonly status?: number;
  readonly source?: MediaErrorSource;
  readonly invalidParam?: string;
  readonly invalidReason?: string;
  readonly message?: string;
};

export type MediaValidationIssue = {
  readonly path: string;
  readonly message: string;
};

export type MediaSdkErrorOptions = {
  readonly code: string;
  readonly source?: MediaErrorSource;
  readonly category?: MediaErrorCategory;
  readonly status?: number;
  readonly retryable?: boolean;
  readonly remoteTerminal?: boolean;
  readonly invalidParam?: string;
  readonly invalidReason?: string;
  readonly issues?: readonly MediaValidationIssue[];
  readonly retryAfterMs?: number;
  readonly taskId?: string;
  readonly originalTaskId?: string;
  readonly requestId?: string;
  readonly remoteOutput?: RemoteTaskOutput;
  readonly deliveryRecord?: DeliveryRecord<unknown>;
  /**
   * True when an error occurred after a non-replayable side effect (such as consuming a single-use
   * upload stream) and the concurrency scheduler must NEVER requeue the outer task.
   */
  readonly nonRequeueable?: boolean;
  readonly cause?: unknown;
};

function sanitizeArtifactUrlForLog(url: string): string {
  const qIndex = url.indexOf('?');
  const hIndex = url.indexOf('#');
  const cut =
    qIndex >= 0 && hIndex >= 0 ? Math.min(qIndex, hIndex) : qIndex >= 0 ? qIndex : hIndex;
  const stripped = cut >= 0 ? `${url.slice(0, cut)}?[REDACTED]` : url;
  return redactSecrets(stripped);
}

function sanitizeRemoteOutputForLog(output: RemoteTaskOutput): Record<string, unknown> {
  return {
    ...output,
    artifacts: output.artifacts.map(art => ({
      ...art,
      ...(typeof art.url === 'string' ? { url: sanitizeArtifactUrlForLog(art.url) } : {}),
    })),
  };
}

function sanitizeDeliveryRecordForLog(record: DeliveryRecord<unknown>): Record<string, unknown> {
  return {
    ...record,
    remoteOutput: sanitizeRemoteOutputForLog(record.remoteOutput),
  };
}

const SAFE_CODE_PATTERN = /^[A-Za-z0-9_.-]{1,80}$/;
export const SAFE_TASK_ID_PATTERN = /^[a-zA-Z0-9_~.:-]{1,180}$/;
const MEDIA_SDK_ERROR_BRAND = Symbol.for('@opendesignai/media-sdk/MediaSdkError');

const DELIVERY_FAILED_CODES: ReadonlySet<string> = new Set([
  'delivery_failed',
  'delivery_timeout',
  'staging_failed',
  'staging_record_not_found',
  'truncated_download',
  'download_failed',
  'download_too_large',
  'download_write_closed',
  'invalid_download_url',
  'unsafe_download_url',
  'invalid_redirect',
  'too_many_redirects',
  'video_content_expired',
  'video_task_not_found',
  'content_expired',
]);

const POLICY_BLOCKED_CODES: ReadonlySet<string> = new Set([
  'content_policy_violation',
  'safety_blocked',
  'moderation_blocked',
  'nsfw_blocked',
  'policy_violation',
  'content_filtered',
  'prohibited_content',
  'safety_filter',
]);

const AUTH_OR_BILLING_CODES: ReadonlySet<string> = new Set([
  'untrusted_caller',
  'unauthorized',
  'forbidden',
  'tier_not_entitled',
  'media_tier_not_included',
  'insufficient_credits',
  'insufficient_balance',
  'balance_insufficient',
  'balance_low',
  'credits_exhausted',
  'billing_past_due',
  'subscription_past_due',
  'payment_method_required',
  'quota_exceeded',
  'plan_required',
  'plan_upgrade_required',
  'upgrade_required',
  'account_not_entitled',
  'plan_not_entitled',
  'tier_model_not_entitled',
  'tier_request_kind_not_entitled',
  'model_not_entitled',
  'model_access_denied',
  'media_not_included',
  'plus_required',
  'entitlement_required',
  'billing_error',
  'account_suspended',
  'payment_required',
]);

const PROVIDER_CAPACITY_CODES: ReadonlySet<string> = new Set([
  'server_busy',
  'provider_overloaded',
  'provider_busy',
  'upstream_busy',
  'upstream_rate_limited',
  'capacity_exceeded',
  'model_overloaded',
  'provider_concurrency_exceeded',
  'upstream_capacity_unavailable',
]);

const TENANT_CONCURRENCY_CODES: ReadonlySet<string> = new Set([
  'local_queue_full',
  'queue_full',
  'local_concurrency_timeout',
  'concurrency_limit',
  'concurrency_limit_exceeded',
  'video_concurrency_limit_exceeded',
  'plan_concurrency_limit',
  'tenant_concurrency_limit',
  'too_many_concurrent_tasks',
  'rate_limited',
  'rate_limit_exceeded',
  'tier_limit_exceeded',
  'too_many_requests',
]);

const USER_INPUT_CODES: ReadonlySet<string> = new Set([
  'invalid_request',
  'invalid_parameters',
  'invalid_media_attribution',
  'unsupported_media_type',
  'asset_too_large',
  'file_too_large',
  'model_edits_unsupported',
  'model_not_found',
  'model_unavailable',
]);

const CAPACITY_SEMANTICS_RE = /\b(?:busy|overload(?:ed)?|capacity)\b|busy|overload|capacity/i;
const UPSTREAM_CAPACITY_CODE_RE = /upstream|provider|server|capacity|overload/i;

/**
 * Classify a media error into one of 7 high-signal operational attribution categories.
 */
export function classifyMediaErrorCategory(input: MediaErrorClassificationInput): MediaErrorCategory {
  const code = typeof input.code === 'string' ? input.code.trim().toLowerCase() : '';
  const message = typeof input.message === 'string' ? input.message : '';
  const status = input.status;
  const source = input.source;

  // 1. Delivery / download failures & expired downloadable outputs
  if (
    source === 'delivery'
    || source === 'download'
    || status === 410
    || (code !== '' && DELIVERY_FAILED_CODES.has(code))
  ) {
    return 'delivery_failed';
  }

  // 2. Safety / moderation / content policy blocks
  if (code !== '' && POLICY_BLOCKED_CODES.has(code)) {
    return 'policy_blocked';
  }

  // 3. Authentication, authorization, entitlement, or billing failures
  if (
    status === 401
    || status === 402
    || status === 403
    || (code !== '' && AUTH_OR_BILLING_CODES.has(code))
  ) {
    return 'auth_or_billing';
  }

  // 4. Upstream / provider capacity exhaustion (checked before generic 429 tenant concurrency)
  if (
    (code !== '' && PROVIDER_CAPACITY_CODES.has(code))
    || (status === 503 && (CAPACITY_SEMANTICS_RE.test(code) || CAPACITY_SEMANTICS_RE.test(message)))
    || (status === 429 && code !== '' && UPSTREAM_CAPACITY_CODE_RE.test(code) && CAPACITY_SEMANTICS_RE.test(code))
  ) {
    return 'provider_capacity';
  }

  // 5. Tenant / plan / local concurrency & rate limits
  if ((code !== '' && TENANT_CONCURRENCY_CODES.has(code)) || status === 429) {
    return 'tenant_concurrency';
  }

  // 6. User input / validation / unsupported model errors
  if (
    (code !== '' && USER_INPUT_CODES.has(code))
    || (typeof input.invalidParam === 'string' && input.invalidParam.trim().length > 0)
    || input.invalidReason === 'model_unavailable'
    || input.invalidReason === 'model_edits_unsupported'
    || status === 400
    || status === 413
    || status === 415
    || status === 422
  ) {
    return 'user_input';
  }

  // 7. Remaining transport, timeout, abort, storage, and 5xx infrastructure failures
  return 'infra_error';
}

/** Redact bearer tokens, internal tokens, and signed query strings from arbitrary text before surfacing in errors. */
export function redactSecrets(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/((?:x-internal-token|internal_token)\s*[:=]\s*)[^\s"',;}{]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:X-Amz-Signature|X-Amz-Security-Token|Signature|token|key|api_key|access_token)=)[^&\s"'<>]+/gi, '$1[REDACTED]');
}

export function boundedErrorCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return SAFE_CODE_PATTERN.test(trimmed) ? trimmed : undefined;
}

export class MediaSdkError extends Error {
  readonly [MEDIA_SDK_ERROR_BRAND] = true;
  readonly code: string;
  readonly source: MediaErrorSource;
  readonly category: MediaErrorCategory;
  readonly status?: number;
  readonly retryable: boolean;
  readonly remoteTerminal: boolean;
  readonly invalidParam?: string;
  readonly invalidReason?: string;
  readonly issues?: readonly MediaValidationIssue[];
  readonly retryAfterMs?: number;
  readonly taskId?: string;
  readonly originalTaskId?: string;
  readonly requestId?: string;
  readonly remoteOutput?: RemoteTaskOutput;
  readonly deliveryRecord?: DeliveryRecord<unknown>;
  readonly nonRequeueable: boolean;

  constructor(message: string, options: MediaSdkErrorOptions) {
    super(redactSecrets(message), options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'MediaSdkError';
    this.code = boundedErrorCode(options.code) ?? 'unknown_error';
    this.source = options.source ?? 'api';
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.remoteTerminal = options.remoteTerminal ?? false;
    this.invalidParam = options.invalidParam;
    this.invalidReason = options.invalidReason;
    this.issues = options.issues;
    this.retryAfterMs = options.retryAfterMs;
    this.taskId = options.taskId;
    this.originalTaskId = options.originalTaskId;
    this.requestId = options.requestId;
    this.remoteOutput = options.remoteOutput;
    this.deliveryRecord = options.deliveryRecord;
    this.nonRequeueable = options.nonRequeueable ?? false;
    this.category =
      options.category
      ?? classifyMediaErrorCategory({
        code: this.code,
        source: this.source,
        status: this.status,
        invalidParam: this.invalidParam,
        invalidReason: this.invalidReason,
        message: this.message,
      });
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      source: this.source,
      category: this.category,
      ...(this.status !== undefined ? { status: this.status } : {}),
      retryable: this.retryable,
      remoteTerminal: this.remoteTerminal,
      ...(this.nonRequeueable ? { nonRequeueable: true } : {}),
      ...(this.invalidParam !== undefined ? { invalidParam: this.invalidParam } : {}),
      ...(this.invalidReason !== undefined ? { invalidReason: this.invalidReason } : {}),
      ...(this.issues !== undefined ? { issues: this.issues } : {}),
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
      ...(this.taskId !== undefined ? { taskId: this.taskId } : {}),
      ...(this.originalTaskId !== undefined ? { originalTaskId: this.originalTaskId } : {}),
      ...(this.requestId !== undefined ? { requestId: this.requestId } : {}),
      ...(this.remoteOutput !== undefined ? { remoteOutput: sanitizeRemoteOutputForLog(this.remoteOutput) } : {}),
      ...(this.deliveryRecord !== undefined ? { deliveryRecord: sanitizeDeliveryRecordForLog(this.deliveryRecord) } : {}),
    };
  }
}

export function isMediaSdkError(value: unknown): value is MediaSdkError {
  return (
    value instanceof MediaSdkError
    || (value instanceof Error && (value as unknown as Record<symbol, unknown>)[MEDIA_SDK_ERROR_BRAND] === true)
  );
}

export function parseRetryAfterMs(headerValue: string | null | undefined, maxMs = 30_000): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs > 0) {
    return Math.min(Math.max(Math.round(secs * 1000), 250), maxMs);
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    const delta = timestamp - Date.now();
    if (delta > 0) return Math.min(Math.max(delta, 250), maxMs);
  }
  return undefined;
}

export function classifyInvalidIssueReason(invalidParam: string | undefined, rawMessage: unknown): string | undefined {
  if (invalidParam !== 'model' || typeof rawMessage !== 'string') return undefined;
  const normalized = rawMessage.trim().toLowerCase();
  if (normalized === 'unknown or unavailable model') return 'model_unavailable';
  if (normalized === 'model does not support image edits') return 'model_edits_unsupported';
  return undefined;
}

export type ParsedUpstreamError = {
  readonly code?: string;
  readonly message?: string;
  readonly retryable?: boolean;
  readonly invalidParam?: string;
  readonly invalidReason?: string;
  readonly issues?: readonly MediaValidationIssue[];
  readonly originalTaskId?: string;
  readonly retryAfterMs?: number;
  readonly requestId?: string;
};

/** Read a bounded non-2xx JSON body without leaking supplier internals or blowing memory. */
export async function readCappedText(response: Response, maxBytes = 65_536): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(merged);
}

export async function parseUpstreamError(response: Response, maxBytes = 65_536): Promise<ParsedUpstreamError> {
  const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
  const requestId = response.headers.get('x-request-id')?.trim() || undefined;
  try {
    const text = await readCappedText(response, maxBytes);
    const body = JSON.parse(text) as {
      error?: string | { code?: unknown; error_code?: unknown; param?: unknown; message?: unknown; retryable?: unknown };
      code?: unknown;
      error_code?: unknown;
      message?: unknown;
      original_task_id?: unknown;
      issues?: Array<{ path?: unknown; message?: unknown }>;
    };
    const errorObj = typeof body?.error === 'object' && body.error !== null ? body.error : undefined;
    const code =
      boundedErrorCode(errorObj?.code)
      ?? boundedErrorCode(errorObj?.error_code)
      ?? boundedErrorCode(body?.error_code)
      ?? boundedErrorCode(body?.code)
      ?? boundedErrorCode(body?.error);
    const issues: MediaValidationIssue[] | undefined = Array.isArray(body?.issues)
      ? body.issues
          .filter((item): item is { path?: unknown; message?: unknown } => Boolean(item) && typeof item === 'object')
          .map(item => ({
            path: typeof item.path === 'string' ? item.path.trim().slice(0, 120) : '',
            message: typeof item.message === 'string' ? redactSecrets(item.message.trim()).slice(0, 300) : '',
          }))
          .filter(item => item.path.length > 0 || item.message.length > 0)
          .slice(0, 16)
      : undefined;
    const firstIssue = issues?.[0];
    const rawParam = firstIssue?.path || (typeof errorObj?.param === 'string' ? errorObj.param.trim() : undefined);
    const invalidParam = rawParam ? rawParam.split('.')[0]?.toLowerCase() : undefined;
    const invalidReason = classifyInvalidIssueReason(invalidParam, firstIssue?.message ?? errorObj?.message);
    const rawMessage =
      typeof errorObj?.message === 'string'
        ? errorObj.message
        : typeof body?.message === 'string'
          ? body.message
          : firstIssue?.message;
    const originalTaskId =
      typeof body?.original_task_id === 'string' && SAFE_TASK_ID_PATTERN.test(body.original_task_id)
        ? body.original_task_id
        : undefined;
    return {
      ...(code ? { code } : {}),
      ...(rawMessage ? { message: redactSecrets(rawMessage.trim()).slice(0, 400) } : {}),
      ...(typeof errorObj?.retryable === 'boolean' ? { retryable: errorObj.retryable } : {}),
      ...(invalidParam ? { invalidParam } : {}),
      ...(invalidReason ? { invalidReason } : {}),
      ...(issues?.length ? { issues } : {}),
      ...(originalTaskId ? { originalTaskId } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(requestId ? { requestId } : {}),
    };
  } catch {
    return {
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(requestId ? { requestId } : {}),
    };
  }
}

export function isRetryableHttpStatus(status: number, code?: string): boolean {
  if (status === 409 && (code === 'request_in_progress' || code === 'output_recovery_pending')) return true;
  if (status === 429 || status === 502 || status === 503 || status === 504 || status === 500) return true;
  return false;
}
