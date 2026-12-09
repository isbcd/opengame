/**
 * Structured, credential-safe error taxonomy for `@opendesignai/media-sdk`.
 *
 * Uses explicit fields (no parameter properties) to satisfy `erasableSyntaxOnly: true`.
 */

export type MediaErrorSource = 'local' | 'api' | 'storage' | 'download' | 'provider';

export type MediaValidationIssue = {
  readonly path: string;
  readonly message: string;
};

export type MediaSdkErrorOptions = {
  readonly code: string;
  readonly source?: MediaErrorSource;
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
  readonly cause?: unknown;
};

const SAFE_CODE_PATTERN = /^[A-Za-z0-9_.-]{1,80}$/;
const MEDIA_SDK_ERROR_BRAND = Symbol.for('@opendesignai/media-sdk/MediaSdkError');

/** Redact bearer tokens and signed query strings from arbitrary text before surfacing in errors. */
export function redactSecrets(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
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
      typeof body?.original_task_id === 'string' && /^[a-zA-Z0-9_~-]{1,180}$/.test(body.original_task_id)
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
