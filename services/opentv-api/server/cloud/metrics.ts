import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer } from 'node:http';
import type { Context, MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import {
  createNodeLens,
  parseTraceparent,
  type HonoContextLike,
  type LensSerializedContext,
  type NodeCarrierOptions,
  type NodeLensClient,
  type NodeOtlpTracesConfig,
  type NodePropagatingFetchOptions,
  type StructuredLogEntry,
} from '@powerformer/lens/node';
import * as prometheus from 'prom-client';
import type { ZodError } from 'zod';
import { OPENTV_INTERNAL_PREFIX, OPENTV_PREVIEW_PREFIX } from '../../../../packages/opentv-contracts/index.ts';
import { cloudPrefix } from '../../../../packages/opentv-shared/cloud-contracts.ts';
import { setActiveTraceContextProvider, type ExternalTraceContext } from '../providers/amr-request.ts';

export type OpenTvServiceRole = 'api' | 'worker-gen' | 'worker-media';
export type OpenTvSurface = 'cloud' | 'desktop';
export type OpenTvCallerSource = 'external_mcp' | 'internal_pilot' | 'web' | 'other';
export type OpenTvMcpCallerSource = 'external_mcp' | 'internal_pilot';
export type OpenTvModality = 'video' | 'image' | 'audio' | 'text' | 'catalog' | 'estimate' | 'other';
export type OpenTvFailureCode =
  | 'none' | 'invalid_input' | 'unauthorized' | 'forbidden' | 'insufficient_balance'
  | 'quote_required' | 'not_found' | 'conflict' | 'rate_limited' | 'timeout'
  | 'upstream_error' | 'service_unavailable' | 'other';

export interface OpenTvTraceCarrier extends LensSerializedContext {
  readonly is_synthetic?: boolean;
  readonly caller_source?: OpenTvCallerSource;
}

const STANDARD_HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const ALLOWED_CALLER_SOURCES = new Set<string>(['external_mcp', 'internal_pilot', 'web', 'other']);
const ALLOWED_MODALITIES = new Set<string>(['video', 'image', 'audio', 'text', 'catalog', 'estimate', 'other']);
const ALLOWED_FAILURE_CODES = new Set<string>([
  'none', 'invalid_input', 'unauthorized', 'forbidden', 'insufficient_balance',
  'quote_required', 'not_found', 'conflict', 'rate_limited', 'timeout',
  'upstream_error', 'service_unavailable', 'other',
]);
const CLOUD_SEGMENTS = new Set([
  'projects', 'assets', 'generation', 'materials', 'adapt', 'remake',
  '3d', 'quotes', 'interactive', 'pilot', 'models', 'features', 'account',
]);
const OTLP_IGNORE_PATHS = [
  '/metrics', '/api/health/live', '/api/health/ready',
  `${cloudPrefix}/health/live`, `${cloudPrefix}/health/ready`,
] as const;
const HEALTH_SILENT_ROUTES = new Set<string>(OTLP_IGNORE_PATHS);
const DEFAULT_OTLP_ERROR_LOG_INTERVAL_MS = 60_000;
const SAFE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_REQ_ID_RE = /^req_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_HEX32_RE = /^[0-9a-f]{32}$/i;
const SAFE_USER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SECRET_ID_PREFIX_RE = /^(?:sk-|om_pat_|om_pl_|om_pt_|sntry[su]_|ph[cx]_|gh[pousr]_|github_pat_|AKIA|eyJ)/i;
const RAW_BASE64URL_PAT_RE = /^[A-Za-z0-9_-]{43}$/;

interface ActiveExecutionContext {
  readonly synthetic: boolean;
  readonly getCallerSource: () => OpenTvCallerSource | undefined;
  readonly exportCarrier: () => OpenTvTraceCarrier;
  readonly traceContext: () => ExternalTraceContext | undefined;
}

const activeExecutionStorage = new AsyncLocalStorage<ActiveExecutionContext>();

export function getActiveTraceCarrier(): OpenTvTraceCarrier | undefined {
  const carrier = activeExecutionStorage.getStore()?.exportCarrier();
  return carrier && Object.keys(carrier).length > 0 ? carrier : undefined;
}

export interface MetricsOptions {
  readonly role?: OpenTvServiceRole;
  readonly listen?: boolean;
  readonly collectDefaultMetrics?: boolean;
  readonly accessLogs?: boolean;
  readonly logSink?: (entry: StructuredLogEntry) => void;
  readonly otlpOverrides?: Partial<NodeOtlpTracesConfig>;
}

export function normalizeSurface(raw?: string): OpenTvSurface {
  return raw?.trim().toLowerCase() === 'desktop' ? 'desktop' : 'cloud';
}

export function normalizeHttpMethod(method: string): string {
  const upper = method.trim().toUpperCase();
  return STANDARD_HTTP_METHODS.has(upper) ? upper : 'OTHER';
}

export function normalizeHttpStatus(status: number): string {
  return Number.isInteger(status) && status >= 100 && status <= 599 ? String(status) : 'unknown';
}

export function sanitizeCorrelationId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (SAFE_UUID_RE.test(trimmed) || SAFE_REQ_ID_RE.test(trimmed) || SAFE_HEX32_RE.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function sanitizeUserId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!SAFE_USER_ID_RE.test(trimmed)) return undefined;
  if (SECRET_ID_PREFIX_RE.test(trimmed)) return undefined;
  if (RAW_BASE64URL_PAT_RE.test(trimmed) && !SAFE_UUID_RE.test(trimmed) && !SAFE_HEX32_RE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export function sanitizeTraceCarrier(
  raw: LensSerializedContext | Record<string, unknown> | null | undefined,
): OpenTvTraceCarrier {
  if (!raw || typeof raw !== 'object') return {};
  const record = raw as Record<string, unknown>;
  const tp = typeof record.traceparent === 'string' && parseTraceparent(record.traceparent)
    ? record.traceparent.trim().toLowerCase()
    : undefined;
  const requestId = sanitizeCorrelationId(record.request_id);
  const sessionId = sanitizeCorrelationId(record.session_id);
  const anonymousId = sanitizeCorrelationId(record.anonymous_id);
  const userId = sanitizeUserId(record.user_id);
  const isSynthetic = record.is_synthetic === true;
  const callerSource =
    typeof record.caller_source === 'string' && ALLOWED_CALLER_SOURCES.has(record.caller_source)
      ? (record.caller_source as OpenTvCallerSource)
      : undefined;
  return {
    ...(tp ? { traceparent: tp } : {}),
    ...(requestId ? { request_id: requestId } : {}),
    ...(sessionId ? { session_id: sessionId } : {}),
    ...(anonymousId ? { anonymous_id: anonymousId } : {}),
    ...(userId ? { user_id: userId } : {}),
    ...(isSynthetic ? { is_synthetic: true } : {}),
    ...(callerSource ? { caller_source: callerSource } : {}),
  };
}

export function normalizeFailureCode(raw?: string | null): OpenTvFailureCode {
  if (!raw) return 'other';
  const normalized = raw.trim().toLowerCase();
  if (ALLOWED_FAILURE_CODES.has(normalized)) return normalized as OpenTvFailureCode;
  if (normalized.includes('invalid') || normalized.includes('bad_request')) return 'invalid_input';
  if (normalized.includes('quote')) return 'quote_required';
  if (normalized.includes('balance')) return 'insufficient_balance';
  if (normalized.includes('unauth')) return 'unauthorized';
  if (normalized.includes('forbid') || normalized.includes('revoked') || normalized.includes('denied')) return 'forbidden';
  if (normalized.includes('not_found')) return 'not_found';
  if (normalized.includes('conflict') || normalized.includes('duplicate') || normalized.includes('stale')) return 'conflict';
  if (normalized.includes('rate') || normalized.includes('limit')) return 'rate_limited';
  if (normalized.includes('timeout')) return 'timeout';
  if (normalized.includes('upstream')) return 'upstream_error';
  if (normalized.includes('unavailable')) return 'service_unavailable';
  return 'other';
}

export function mapStatusToFailureCode(status: number, rawCode?: string): OpenTvFailureCode {
  if (status < 400) return 'none';
  if (rawCode) {
    const explicit = normalizeFailureCode(rawCode);
    if (explicit !== 'other') return explicit;
  }
  if (status === 402) return 'insufficient_balance';
  if (status === 400 || status === 422) return 'invalid_input';
  if (status === 401) return 'unauthorized';
  if (status === 403 || status === 423) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status === 504) return 'timeout';
  if (status === 502) return 'upstream_error';
  if (status === 503) return 'service_unavailable';
  return 'other';
}

function isWildcardPattern(pattern: string): boolean {
  return !pattern || pattern === '*' || pattern === '/*' ||
    pattern === `${cloudPrefix}/*` || pattern === `${OPENTV_INTERNAL_PREFIX}/*` || pattern === '/api/*';
}

/**
 * Resolves a bounded, low-cardinality route template for Prometheus labels and Loki metadata.
 * Never emits dynamic IDs, tokens, or arbitrary paths into Prometheus.
 */
export function normalizeHttpRoute(matchedPattern: string | undefined, requestPathname: string, status: number): string {
  const raw = (matchedPattern ?? '').trim().replace(/\/{2,}/g, '/');
  if (!isWildcardPattern(raw)) {
    return raw.length > 1 && raw.endsWith('/') ? raw.slice(0, -1) : raw;
  }
  const pathname = (requestPathname.split(/[?#]/, 1)[0] || '/').replace(/\/{2,}/g, '/');
  if (HEALTH_SILENT_ROUTES.has(pathname)) return pathname;
  if (pathname === `${cloudPrefix}/mcp`) return `${cloudPrefix}/mcp`;
  if (pathname.startsWith(`${OPENTV_PREVIEW_PREFIX}/`)) return `${OPENTV_PREVIEW_PREFIX}/:slug`;
  if (pathname.startsWith(`${OPENTV_INTERNAL_PREFIX}/`)) return `${OPENTV_INTERNAL_PREFIX}/*`;
  if (pathname.startsWith(`${cloudPrefix}/`)) {
    const seg = pathname.slice(cloudPrefix.length + 1).split('/', 1)[0];
    return seg && CLOUD_SEGMENTS.has(seg) ? `${cloudPrefix}/${seg}/*` : `${cloudPrefix}/*`;
  }
  return status === 404 ? 'unmatched' : '/other';
}

export function isSyntheticRequest(c: Pick<Context, 'req'>): boolean {
  return c.req.header('x-od-synthetic') === '1' || c.req.query('is_synthetic') === '1';
}

export function extractRejectedField(error: ZodError): string | undefined {
  const joined = error.issues[0]?.path.map(String).join('.') ?? '';
  const cleaned = joined.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 128);
  return cleaned || undefined;
}

export function sanitizeErrorText(value: string): string {
  return String(value)
    .replace(/\b(?:Bearer|Basic)\s+[^\s"',;}]+/gi, '[redacted-auth]')
    .replace(
      /([\w-]*(?:token|secret|password|passwd|authorization|cookie|api.?key|signature)[\w-]*["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s,&;}]+)/gi,
      '$1[redacted]',
    )
    .replace(
      /\b(?:sk-[\w-]{8,}|om_pat_[\w-]{8,}|om_pt_[\w-]+\.[\w-]+|om_pl_[\w-]{43}|sntry[su]_[\w-]{8,}|ph[cx]_[\w-]{8,}|gh[pousr]_[\w]{12,}|github_pat_[\w]{12,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g,
      '[redacted-token]',
    )
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[redacted-email]')
    .slice(0, 512);
}

function scrubLogValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return sanitizeErrorText(value);
  if (depth >= 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => scrubLogValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = scrubLogValue(v, depth + 1);
  }
  return out;
}

function scrubLogEntry(entry: StructuredLogEntry): StructuredLogEntry {
  return scrubLogValue(entry, 0) as StructuredLogEntry;
}

function toSafeError(error: unknown): Error {
  if (error instanceof Error) {
    const safe = new Error(sanitizeErrorText(error.message || 'Unhandled error'));
    safe.name = sanitizeErrorText(error.name || 'Error');
    if (error.stack) safe.stack = sanitizeErrorText(error.stack);
    return safe;
  }
  const safe = new Error(sanitizeErrorText(String(error ?? 'Unknown error')));
  safe.name = 'UnknownError';
  delete safe.stack;
  return safe;
}

function createSanitizedLensContext(c: Context): HonoContextLike {
  return {
    req: {
      method: c.req.method,
      path: c.req.path,
      url: c.req.url,
      header(name: string): string | undefined {
        const raw = c.req.header(name);
        if (!raw) return undefined;
        const lower = name.toLowerCase();
        if (lower === 'traceparent') {
          return parseTraceparent(raw) ? raw.trim().toLowerCase() : undefined;
        }
        if (
          lower === 'x-request-id' ||
          lower === 'x-tracert-session-id' ||
          lower === 'x-tracert-anonymous-id'
        ) {
          return sanitizeCorrelationId(raw);
        }
        return raw;
      },
    },
    get res() {
      return c.res;
    },
    header(name: string, value: string) {
      c.header(name, value);
    },
  };
}

async function resolve402FailureCode(c: Context): Promise<OpenTvFailureCode> {
  const res = c.res;
  if (!res || !(res.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) {
    return 'insufficient_balance';
  }
  try {
    const body = (await res.clone().json()) as { error?: unknown; code?: unknown } | null;
    const raw = typeof body?.code === 'string'
      ? body.code
      : typeof body?.error === 'string'
        ? body.error
        : undefined;
    return mapStatusToFailureCode(402, raw);
  } catch {
    return 'insufficient_balance';
  }
}

export function resolveOtlpTracesEndpoint(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() || env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (!env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim()) {
      const cleanPath = parsed.pathname.replace(/\/+$/, '');
      parsed.pathname = cleanPath.endsWith('/v1/traces') ? cleanPath : `${cleanPath}/v1/traces`;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function resolveRole(env: NodeJS.ProcessEnv, explicit?: OpenTvServiceRole): OpenTvServiceRole {
  if (explicit) return explicit;
  const raw = env.OPENTV_SERVICE_ROLE?.trim();
  return raw === 'worker-gen' || raw === 'worker-media' ? raw : 'api';
}

export function metrics(env: NodeJS.ProcessEnv, options: MetricsOptions = {}) {
  const role = resolveRole(env, options.role);
  const product = 'opentv' as const;
  const surface = normalizeSurface(env.APP_SURFACE);
  const app = role === 'api' ? 'opentv-api' : `opentv-${role}`;
  const environment = env.LENS_ENVIRONMENT?.trim() || env.NODE_ENV?.trim() || 'local';
  const release = env.LENS_RELEASE?.trim() || env.APP_VERSION?.trim() || undefined;
  const accessLogs = options.accessLogs ?? env.LENS_ACCESS_LOG !== 'false';

  const register = new prometheus.Registry();
  if (options.collectDefaultMetrics !== false) {
    prometheus.collectDefaultMetrics({ register, prefix: 'opentv_' });
  }

  // Base HTTP metrics: strictly capped at 5 low-cardinality labels (Prometheus 70GB guard).
  const httpRequestsTotal = new prometheus.Counter({
    name: 'opentv_http_requests_total',
    help: 'Total HTTP requests served by opentv-api.',
    labelNames: ['method', 'route', 'status', 'product', 'surface'] as const,
    registers: [register],
  });
  const httpRequestDurationSeconds = new prometheus.Histogram({
    name: 'opentv_http_request_duration_seconds',
    help: 'HTTP request latency in seconds for opentv-api.',
    labelNames: ['method', 'route', 'status', 'product', 'surface'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [register],
  });
  const httpInFlight = new prometheus.Gauge({
    name: 'opentv_http_in_flight',
    help: 'Current number of in-flight HTTP requests in opentv-api.',
    labelNames: ['product', 'surface'] as const,
    registers: [register],
  });
  // Dedicated business counters (strictly without `route` label).
  const mcpRequestsTotal = new prometheus.Counter({
    name: 'opentv_mcp_requests_total',
    help: 'Total OpenTV MCP and Pilot requests by caller source, outcome, and bounded failure code.',
    labelNames: ['product', 'surface', 'caller_source', 'outcome', 'failure_code'] as const,
    registers: [register],
  });
  const multimodalRequestsTotal = new prometheus.Counter({
    name: 'opentv_multimodal_requests_total',
    help: 'Total OpenTV upstream multimodal AMR requests by caller source, modality, outcome, and failure code.',
    labelNames: ['product', 'surface', 'caller_source', 'modality', 'outcome', 'failure_code'] as const,
    registers: [register],
  });
  const serviceErrorsTotal = new prometheus.Counter({
    name: 'opentv_service_errors_total',
    help: 'Total unhandled runtime and dependency errors in OpenTV services.',
    labelNames: ['product', 'surface'] as const,
    registers: [register],
  });

  const configuredOtlp = options.otlpOverrides?.tracesEndpoint !== undefined
    ? options.otlpOverrides.tracesEndpoint
    : role === 'worker-media' ? undefined : resolveOtlpTracesEndpoint(env);
  const rawSample = Number(env.OTEL_TRACES_SAMPLE_RATE?.trim() || env.LENS_OTLP_SAMPLE_RATE?.trim() || '1');
  const sampleRate = Number.isFinite(rawSample) ? Math.min(1, Math.max(0, rawSample)) : 1;

  let lastOtlpWarnAt = 0;
  let lensRef: NodeLensClient | undefined;
  const otlp: NodeOtlpTracesConfig | undefined = configuredOtlp
    ? {
        tracesEndpoint: configuredOtlp,
        sampleRate: options.otlpOverrides?.sampleRate ?? sampleRate,
        ignorePaths: options.otlpOverrides?.ignorePaths ?? [...OTLP_IGNORE_PATHS],
        onError(err) {
          const now = Date.now();
          if (lastOtlpWarnAt > 0 && now - lastOtlpWarnAt < DEFAULT_OTLP_ERROR_LOG_INTERVAL_MS) return;
          lastOtlpWarnAt = now;
          lensRef?.log('warn', 'otlp_export_failed', {
            product, surface,
            reason: sanitizeErrorText(err instanceof Error ? err.message : 'export_error'),
          });
        },
        ...options.otlpOverrides,
        resourceAttributes: {
          product,
          surface,
          ...options.otlpOverrides?.resourceAttributes,
        },
      }
    : undefined;

  const baseLogSink = options.logSink ?? ((entry: StructuredLogEntry) => {
    process.stdout.write(`${JSON.stringify(entry)}\n`);
  });
  const lens = createNodeLens({
    app, environment, ...(release ? { release } : {}), scopeId: product,
    ...(otlp ? { otlp } : {}),
    logSink(entry) {
      baseLogSink(scrubLogEntry(entry));
    },
  });
  lensRef = lens;

  // Bind AMR traceparent continuity via per-async-request ALS (no cross-instance collision).
  setActiveTraceContextProvider(() => activeExecutionStorage.getStore()?.traceContext());

  const server = createServer(async (req, res) => {
    if (req.url !== '/metrics' || req.method !== 'GET') return res.writeHead(404).end();
    res.setHeader('Content-Type', register.contentType);
    res.end(await register.metrics());
  });
  if (options.listen !== false && env.METRICS_PORT) {
    server.listen(Number(env.METRICS_PORT), env.METRICS_HOST);
  }

  function isSyntheticContext(): boolean {
    return activeExecutionStorage.getStore()?.synthetic === true;
  }

  function readActiveTraceContext(): ExternalTraceContext | undefined {
    const snap = lens.getContext();
    if (!snap.traceId) return undefined;
    const rawTp = lens.exportContext().traceparent;
    const parsed = parseTraceparent(rawTp);
    const sampled = parsed ? (Number.parseInt(parsed.traceFlags, 16) & 1) === 1 : true;
    return { traceId: snap.traceId, sampled };
  }

  function exportContext(): OpenTvTraceCarrier {
    const validated = sanitizeTraceCarrier(lens.exportContext());
    const callerSource = activeExecutionStorage.getStore()?.getCallerSource();
    return {
      ...validated,
      ...(isSyntheticContext() ? { is_synthetic: true } : {}),
      ...(callerSource ? { caller_source: callerSource } : {}),
    };
  }

  function captureError(
    error: unknown,
    context: {
      readonly area: string;
      readonly feature?: string;
      readonly method?: string;
      readonly route?: string;
      readonly callerSource?: OpenTvCallerSource;
      readonly failureCode?: OpenTvFailureCode;
    },
  ): void {
    const synthetic = isSyntheticContext();
    if (!synthetic) serviceErrorsTotal.inc({ product, surface });
    const safe = toSafeError(error);
    const normalizedRoute = context.route ? normalizeHttpRoute(undefined, context.route, 500) : undefined;
    lens.captureError(safe, {
      area: context.area,
      ...(context.feature ? { feature: context.feature } : {}),
      tags: {
        product,
        surface,
        ...(synthetic ? { is_synthetic: true } : {}),
        ...(context.method ? { method: normalizeHttpMethod(context.method) } : {}),
        ...(normalizedRoute ? { route: normalizedRoute } : {}),
        ...(context.callerSource ? { caller_source: context.callerSource } : {}),
        ...(context.failureCode ? { failure_code: context.failureCode } : {}),
      },
    });
  }

  function honoMiddleware(): MiddlewareHandler {
    const lensHono = lens.honoMiddleware();
    return async (c, next) => {
      c.set('monitor', monitor);
      const synthetic = isSyntheticRequest(c);
      const sanitizedCtx = createSanitizedLensContext(c);
      await activeExecutionStorage.run(
        {
          synthetic,
          getCallerSource: () => (c.get('callerSource') as OpenTvCallerSource | undefined),
          exportCarrier: exportContext,
          traceContext: readActiveTraceContext,
        },
        () =>
          lensHono(sanitizedCtx, async () => {
            const startNs = process.hrtime.bigint();
            if (!synthetic) httpInFlight.inc({ product, surface });
            try {
              await next();
            } finally {
              if (!synthetic) httpInFlight.dec({ product, surface });
              const durationSec = Math.max(0, Number(process.hrtime.bigint() - startNs) / 1e9);
              const status = c.res?.status ?? 500;
              const method = normalizeHttpMethod(c.req.method);
              const leafRoute = [...matchedRoutes(c)].reverse().find(r => r.method !== 'ALL' && !isWildcardPattern(r.path))?.path;
              const route = normalizeHttpRoute(leafRoute, c.req.path, status);

              if (!synthetic && route !== '/metrics') {
                const labels = { method, route, status: normalizeHttpStatus(status), product, surface };
                httpRequestsTotal.inc(labels);
                httpRequestDurationSeconds.observe(labels, durationSec);
              }

              if (accessLogs && !(HEALTH_SILENT_ROUTES.has(route) && status < 400)) {
                const callerSource = c.get('callerSource') as OpenTvCallerSource | undefined;
                let failureCode = c.get('failureCode') as OpenTvFailureCode | undefined;
                if (!failureCode && status >= 400) {
                  failureCode = status === 402 ? await resolve402FailureCode(c) : mapStatusToFailureCode(status);
                }
                const rejectedField = c.get('rejectedField') as string | undefined;
                const actor = c.get('actor') as { workspaceId?: string } | undefined;
                lens.log(status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info', 'http_request', {
                  product, surface, method, route, status,
                  duration_ms: Math.round(durationSec * 1000 * 100) / 100,
                  ...(synthetic ? { is_synthetic: true } : {}),
                  ...(callerSource ? { caller_source: callerSource } : {}),
                  ...(actor?.workspaceId ? { workspace_id: actor.workspaceId } : {}),
                  ...(failureCode && failureCode !== 'none' ? { failure_code: failureCode } : {}),
                  ...(rejectedField ? { rejected_field: rejectedField } : {}),
                });
              }
            }
          }),
      );
    };
  }

  const monitor = {
    product, surface, lens, register,
    identify(userId: string, workspaceId?: string) {
      const safeUserId = sanitizeUserId(userId);
      if (safeUserId) lens.identify(safeUserId);
      if (workspaceId) lens.setContext({ workspaceId });
    },
    error(err?: unknown) {
      captureError(err ?? new Error('Service dependency error'), { area: role, failureCode: 'service_unavailable' });
    },
    captureError,
    recordMcpRequest(params: { readonly callerSource: OpenTvMcpCallerSource; readonly outcome: 'ok' | 'error'; readonly failureCode?: OpenTvFailureCode }) {
      if (isSyntheticContext()) return;
      mcpRequestsTotal.inc({
        product, surface, caller_source: params.callerSource, outcome: params.outcome,
        failure_code: params.outcome === 'ok' ? 'none' : (params.failureCode ?? 'other'),
      });
    },
    recordMultimodal(params: { readonly callerSource?: OpenTvCallerSource; readonly modality: OpenTvModality | string; readonly outcome: 'ok' | 'error'; readonly failureCode?: OpenTvFailureCode }) {
      if (isSyntheticContext()) return;
      const callerSource = params.callerSource ?? activeExecutionStorage.getStore()?.getCallerSource() ?? 'web';
      multimodalRequestsTotal.inc({
        product, surface, caller_source: callerSource,
        modality: ALLOWED_MODALITIES.has(params.modality) ? params.modality : 'other',
        outcome: params.outcome, failure_code: params.outcome === 'ok' ? 'none' : (params.failureCode ?? 'other'),
      });
    },
    honoMiddleware,
    createFetch(fetchOptions?: NodePropagatingFetchOptions) { return lens.createFetch(fetchOptions); },
    exportContext,
    withCarrier<T>(
      carrier: OpenTvTraceCarrier | LensSerializedContext | Record<string, unknown> | null | undefined,
      fn: () => T,
      overrides?: NodeCarrierOptions,
    ): T {
      const validated = sanitizeTraceCarrier(carrier);
      const synthetic = validated.is_synthetic === true;
      const callerSource = validated.caller_source;
      const { is_synthetic: _ignoreSyn, caller_source: _ignoreCaller, ...lensCarrier } = validated;
      const hasCarrier = Object.keys(lensCarrier).length > 0;
      return activeExecutionStorage.run(
        {
          synthetic,
          getCallerSource: () => callerSource,
          exportCarrier: exportContext,
          traceContext: readActiveTraceContext,
        },
        () => lens.withCarrier(hasCarrier ? lensCarrier : undefined, fn, overrides),
      );
    },
    renderMetrics() { return register.metrics(); },
    async close() { if (server.listening) server.close(); await lens.shutdown(); },
  };
  return monitor;
}

export type CloudMonitor = ReturnType<typeof metrics>;
