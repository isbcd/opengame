/**
 * What may go into logs, Lens and metrics about a failure without carrying what a person typed, a credential or a
 * signed address (OPEND-6849).
 *
 * Free text is never kept as it is. An ID is kept when it looks like an ID and holds no credential, e-mail address or
 * URL; otherwise it becomes `redacted:` and the first 16 hex digits of its SHA-256, so the field still says one was
 * there and lines that carry the same value can be matched, without the value. A code is kept when it is a short
 * lower-case code. A stack frame is kept when it points at code, without query strings. Error messages are reduced to
 * the error's name and code.
 */
import { createHash } from 'node:crypto';
import { redactDiagnostic } from '../../scripts/diagnostic-redaction.mjs';

/** What replaces a credential found inside free text. */
export const REDACTED = '[redacted]';

const ID_PATTERN = /^[\w.:/-]{1,256}$/;
const CODE_PATTERN = /^[a-z0-9_-]{1,64}$/;
const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const MAX_FRAMES = 30;
const MAX_LOG_TEXT_CHARS = 300;

/** Credential shapes: AMR grants and tickets, OpenMotion tokens, and common provider keys and JWTs. */
const CREDENTIAL_SOURCE = [
  'amr[-_](?:grant|tmp)[-_][a-z0-9_-]{6,}',
  'amr[-_][a-z]{2,12}[-_][a-z0-9_-]{16,}',
  'om_p(?:at|t|l)_[a-z0-9_.-]{6,}',
  '(?:sk|pk|rk|pat)[_-][a-z0-9_-]{6,}',
  '(?:ghp|gho|ghs|ghu|ghr)_[a-z0-9]{6,}',
  'github_pat_[a-z0-9_]{6,}',
  'ph[cx]_[a-z0-9]{12,}',
  'sntry[su]_[a-z0-9_-]{8,}',
  'xox[baprs]-[a-z0-9-]{6,}',
  'aiza[0-9a-z_-]{16,}',
  'akia[0-9a-z]{16}',
  'eyj[a-z0-9_-]{4,}\\.[a-z0-9_-]{4,}',
].map(source => `(?<![a-z0-9])(?:${source})`).join('|');
const CREDENTIAL_PATTERN = new RegExp(CREDENTIAL_SOURCE, 'i');
const CREDENTIAL_REPLACE_PATTERN = new RegExp(CREDENTIAL_SOURCE, 'gi');
const EMAIL_PATTERN = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const URL_PATTERN = /[a-z][a-z0-9+.-]*:\/\//i;
const AUTHORIZATION_PATTERN = /\b(?:bearer|basic)\s/i;

/** Whether a value holds a credential, an e-mail address, a URL or an authorization header value. */
export function looksSensitive(value: string): boolean {
  return CREDENTIAL_PATTERN.test(value) || EMAIL_PATTERN.test(value) || URL_PATTERN.test(value)
    || AUTHORIZATION_PATTERN.test(value);
}

/** `redacted:` and the first 16 hex digits of the value's SHA-256. */
export function redactedId(value: string): string {
  return `redacted:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;
}

/**
 * A correlation ID from a request header (`x-request-id`, `x-session-id`), as it is unless it looks like a credential,
 * an e-mail address, a URL or an authorization value. The header's format is already checked by Lens.
 */
export function redactSensitiveId(value: string): string {
  return looksSensitive(value) ? redactedId(value) : value;
}

/**
 * An ID as it is when it looks like an ID and holds nothing sensitive, {@link redactedId} when one was given but cannot
 * be kept, and nothing when none was given.
 */
export function safeCorrelationId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return redactedId(String(value));
  return ID_PATTERN.test(value) && !looksSensitive(value) ? value : redactedId(value);
}

/** A short lower-case code (`model_error`, `57p01`, `econnreset`), or nothing. */
export function safeCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const code = value.trim().toLowerCase();
  return CODE_PATTERN.test(code) && !CREDENTIAL_PATTERN.test(code) ? code : undefined;
}

/** The name and code of an error; never its message. */
export function safeErrorSummary(error: unknown): { errorName?: string; errorCode?: string } {
  const name = error instanceof Error && ERROR_NAME_PATTERN.test(error.name) ? error.name : undefined;
  const code = error && typeof error === 'object' ? safeCode((error as { code?: unknown }).code) : undefined;
  return { ...(name ? { errorName: name } : {}), ...(code ? { errorCode: code } : {}) };
}

/**
 * The frames of an error's stack that point at code: query strings are cut, and frames at a remote URL or holding a
 * credential or e-mail address are left out.
 */
export function safeStackFrames(error: unknown): string[] {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return [];
  const frames: string[] = [];
  for (const line of error.stack.split('\n')) {
    if (!/^\s+at\s/.test(line)) continue;
    const frame = line.replace(/\?[^\s():]*/g, '');
    if (URL_PATTERN.test(frame.replace(/\b(?:file|node):\/\//gi, ''))) continue;
    if (CREDENTIAL_PATTERN.test(frame) || EMAIL_PATTERN.test(frame) || AUTHORIZATION_PATTERN.test(frame)) continue;
    frames.push(frame);
    if (frames.length >= MAX_FRAMES) break;
  }
  return frames;
}

/** Free text for a service log: redacted as diagnostics are, credentials cut out, and kept short. */
export function safeLogText(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const text = redactDiagnostic(String(value), process.env).replace(CREDENTIAL_REPLACE_PATTERN, REDACTED);
  return text.length > MAX_LOG_TEXT_CHARS ? `${text.slice(0, MAX_LOG_TEXT_CHARS)}…` : text;
}

const LOG_CODE_FIELDS = new Set(['reason', 'code', 'state', 'cancel', 'phase']);
const LOG_TEXT_FIELDS = new Set(['error', 'message']);

/**
 * The detail of a service log line with every field reduced to what may be logged: IDs and cursors through
 * {@link safeCorrelationId}, reasons, codes and states through {@link safeCode} (`other` when one was given but is not
 * a code), error text through {@link safeLogText}, any other text through {@link safeCorrelationId}. Numbers and
 * booleans are kept; objects are left out.
 */
export function safeLogDetail(detail: Record<string, unknown> | undefined): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail ?? {})) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) safe[key] = value;
    else if (typeof value === 'object') continue;
    else if (LOG_CODE_FIELDS.has(key)) safe[key] = safeCode(value) ?? 'other';
    else if (LOG_TEXT_FIELDS.has(key)) safe[key] = safeLogText(value);
    else safe[key] = safeCorrelationId(value);
  }
  return safe;
}
