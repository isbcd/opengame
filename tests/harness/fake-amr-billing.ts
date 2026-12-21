/**
 * Zero-dependency Fake AMR Billing & Model Gateway HTTP server for L0 self-tests.
 *
 * Strictly mirrors real AMR contracts verified against
 * `powerformer.net/amr/packages/shared/src/index.ts`:
 *   - GET  /api/v1/workspaces/:workspaceId/billing/preflight  (billingPreflightResponseSchema + G-01 dailyQuota)
 *   - GET  /api/v1/workspaces/:workspaceId/billing/usage/summary (workspaceUsageSummaryResponseSchema)
 *   - POST /v1/chat/completions (OpenAI-compatible Model Gateway with requestId idempotency ledger)
 *   - POST /_control/scenario | GET /_control/state | POST /_control/reset
 */

import { randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export type FakeAmrScenarioId =
  | 'B-1' // Paid workspace allow
  | 'B-2' // Daily token limit exceeded (422 + usage_limit_exceeded event)
  | 'B-3' // Insufficient balance (402)
  | 'B-4' // Free workspace denied (403)
  | 'B-5' // Upstream 502/504 failure
  | 'B-6' // Client read timeout / socket destroy
  | 'B-7' // Schema drift (missing schemaVersion / invalid field types)
  | 'B-8'; // Header audit snapshot (verify x-internal-token & no Authorization: Bearer)

export interface DailyQuotaSnapshot {
  limitTokens: number;
  usedTokens: number;
  remainingTokens: number;
  resetsAt: string;
  enforced: boolean;
}

export interface BillingPreflightWindow {
  policyId: string;
  durationSeconds: number;
  resetMode: 'activity_triggered' | 'anchored_recurring';
  usedCredits: string;
  limitCredits: string;
  remainingCredits: string;
  windowStart: string | null;
  resetsAt: string | null;
}

export interface BillingPreflightResponse {
  schemaVersion: 1;
  workspaceId: string;
  workspaceMemberId: string;
  modelId: string | null;
  generatedAt: string;
  fundingSnapshot?: {
    observedAt: string;
    validUntil: string;
  };
  balanceUsd: string;
  codingPlan: {
    workspaceId: string;
    generatedAt: string;
    eligible: boolean;
    tier: 'go' | 'plus' | 'pro' | 'max' | null;
    windows: BillingPreflightWindow[];
  };
  modelCovered: boolean | null;
  funding: 'coding_plan' | 'wallet' | 'gateway';
  fundingCheck?: 'available' | 'insufficient' | 'unknown';
  billingMode?: 'shared';
  taskCheck?: 'ready' | 'requires_recovery' | 'insufficient' | 'model_denied' | 'unknown' | 'task_limit';
  taskCapacity?: {
    running: number;
    limit: number;
    available: boolean;
  } | null;
  /** G-01 additive workspace daily token cap extension. */
  dailyQuota: DailyQuotaSnapshot;
}

export interface WorkspaceUsageSummaryResponse {
  workspaceId: string;
  source: 'doris' | 'postgres';
  summary: {
    totalRequests: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    totalTokens: number;
    activeModelsCount: number;
  };
}

export interface FakeAmrScenarioConfig {
  scenario: FakeAmrScenarioId;
  /** Optional workspace scope; omit to set default global scenario. */
  workspaceId?: string;
  /** Optional HTTP status override (e.g. 502 or 504 for B-5, 200 or 422 for B-2). */
  statusCode?: number;
  /** Which endpoints B-5/B-6 affect (default: 'all'). */
  target?: 'all' | 'preflight' | 'completions';
  /** Retry-after hint in ms for B-5. */
  retryAfterMs?: number;
  /** Read timeout delay in ms for B-6 (default: 5000). */
  delayMs?: number;
  /** Abruptly destroy the socket for B-6 instead of delaying. */
  destroySocket?: boolean;
  /** For B-8: reject requests containing Authorization: Bearer with HTTP 400. */
  rejectBearer?: boolean;
  /** Custom daily quota values (used by B-1 and B-2). */
  dailyQuota?: Partial<DailyQuotaSnapshot>;
  /** Custom balanceUsd (used by B-1/B-3). */
  balanceUsd?: string;
  /** Custom tier (used by B-1). */
  tier?: 'go' | 'plus' | 'pro' | 'max' | null;
  /** Custom assistant reply text for /v1/chat/completions. */
  replyContent?: string;
  /** Token usage returned by /v1/chat/completions. */
  completionTokens?: {
    promptTokens: number;
    completionTokens: number;
  };
}

export interface CapturedAmrRequest {
  id: string;
  timestamp: string;
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  hasAuthorizationBearer: boolean;
  hasInternalToken: boolean;
  body: unknown;
  statusCode: number;
  scenario: FakeAmrScenarioId;
}

export interface AmrBillingLedgerEntry {
  requestId: string;
  workspaceId: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  chargedAt: string;
  attempts: number;
  responseId: string;
}

export interface AmrBillingEvent {
  type: 'usage_limit_exceeded';
  workspaceId: string;
  code: 'usage_limit_exceeded';
  timestamp: string;
  dailyQuota: DailyQuotaSnapshot;
  path: string;
}

export interface FakeAmrState {
  defaultScenario: FakeAmrScenarioConfig;
  workspaceScenarios: Record<string, FakeAmrScenarioConfig>;
  counts: {
    preflight: number;
    summary: number;
    completions: number;
    outboundTotal: number;
    chargedLedgerEntries: number;
    replayedRequestIds: number;
  };
  requests: CapturedAmrRequest[];
  ledger: AmrBillingLedgerEntry[];
  events: AmrBillingEvent[];
  headerViolations: Array<{
    requestId: string;
    path: string;
    timestamp: string;
    authorizationHeader: string;
  }>;
  usageByWorkspace: Record<
    string,
    {
      totalRequests: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      totalTokens: number;
      models: string[];
    }
  >;
}

export interface ContractValidationResult {
  valid: boolean;
  errors: string[];
}

export interface FakeAmrBillingServer {
  readonly port: number;
  readonly baseUrl: string;
  setScenario(config: FakeAmrScenarioConfig): void;
  getState(): FakeAmrState;
  reset(): void;
  close(): Promise<void>;
}

const VALID_TIERS = new Set(['go', 'plus', 'pro', 'max']);
const VALID_FUNDING = new Set(['coding_plan', 'wallet', 'gateway']);
const VALID_FUNDING_CHECK = new Set(['available', 'insufficient', 'unknown']);
const VALID_TASK_CHECK = new Set([
  'ready',
  'requires_recovery',
  'insufficient',
  'model_denied',
  'unknown',
  'task_limit',
]);
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const DECIMAL_STRING_RE = /^-?\d+(\.\d+)?$/;
const DIGITS_RE = /^\d+$/;
const POSITIVE_DIGITS_RE = /^[1-9]\d*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Runtime structural validator mirroring `billingPreflightResponseSchema`
 * from `powerformer.net/amr/packages/shared/src/index.ts` plus G-01 `dailyQuota`.
 */
export function validateBillingPreflightContract(
  payload: unknown,
  options?: { requireDailyQuota?: boolean },
): ContractValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(payload)) {
    return { valid: false, errors: ['payload must be an object'] };
  }
  if (payload.schemaVersion !== 1) errors.push('schemaVersion must equal 1');
  if (typeof payload.workspaceId !== 'string' || payload.workspaceId.length === 0) {
    errors.push('workspaceId must be a non-empty string');
  }
  if (typeof payload.workspaceMemberId !== 'string' || payload.workspaceMemberId.length === 0) {
    errors.push('workspaceMemberId must be a non-empty string');
  }
  if (payload.modelId !== null && (typeof payload.modelId !== 'string' || payload.modelId.length === 0)) {
    errors.push('modelId must be string or null');
  }
  if (typeof payload.generatedAt !== 'string' || !ISO_DATETIME_RE.test(payload.generatedAt)) {
    errors.push('generatedAt must be an ISO UTC datetime string');
  }
  if (payload.fundingSnapshot !== undefined) {
    if (
      !isPlainObject(payload.fundingSnapshot)
      || typeof payload.fundingSnapshot.observedAt !== 'string'
      || !ISO_DATETIME_RE.test(payload.fundingSnapshot.observedAt)
      || typeof payload.fundingSnapshot.validUntil !== 'string'
      || !ISO_DATETIME_RE.test(payload.fundingSnapshot.validUntil)
    ) {
      errors.push('fundingSnapshot must contain valid ISO observedAt and validUntil');
    }
  }
  if (typeof payload.balanceUsd !== 'string' || !DECIMAL_STRING_RE.test(payload.balanceUsd)) {
    errors.push('balanceUsd must be a decimal string');
  }
  if (!isPlainObject(payload.codingPlan)) {
    errors.push('codingPlan must be an object');
  } else {
    const cp = payload.codingPlan;
    if (typeof cp.workspaceId !== 'string' || cp.workspaceId.length === 0) {
      errors.push('codingPlan.workspaceId must be a non-empty string');
    }
    if (typeof cp.generatedAt !== 'string' || !ISO_DATETIME_RE.test(cp.generatedAt)) {
      errors.push('codingPlan.generatedAt must be an ISO UTC datetime string');
    }
    if (typeof cp.eligible !== 'boolean') errors.push('codingPlan.eligible must be boolean');
    if (cp.tier !== null && (typeof cp.tier !== 'string' || !VALID_TIERS.has(cp.tier))) {
      errors.push('codingPlan.tier must be go|plus|pro|max|null');
    }
    if (!Array.isArray(cp.windows)) {
      errors.push('codingPlan.windows must be an array');
    } else {
      for (const [idx, win] of cp.windows.entries()) {
        if (!isPlainObject(win)) {
          errors.push(`codingPlan.windows[${idx}] must be an object`);
          continue;
        }
        if (typeof win.policyId !== 'string' || win.policyId.length === 0) {
          errors.push(`codingPlan.windows[${idx}].policyId invalid`);
        }
        if (typeof win.durationSeconds !== 'number' || !Number.isInteger(win.durationSeconds) || win.durationSeconds <= 0) {
          errors.push(`codingPlan.windows[${idx}].durationSeconds must be positive int`);
        }
        if (win.resetMode !== 'activity_triggered' && win.resetMode !== 'anchored_recurring') {
          errors.push(`codingPlan.windows[${idx}].resetMode invalid`);
        }
        if (typeof win.usedCredits !== 'string' || !DIGITS_RE.test(win.usedCredits)) {
          errors.push(`codingPlan.windows[${idx}].usedCredits must be digit string`);
        }
        if (typeof win.limitCredits !== 'string' || !POSITIVE_DIGITS_RE.test(win.limitCredits)) {
          errors.push(`codingPlan.windows[${idx}].limitCredits must be positive digit string`);
        }
        if (typeof win.remainingCredits !== 'string' || !DIGITS_RE.test(win.remainingCredits)) {
          errors.push(`codingPlan.windows[${idx}].remainingCredits must be digit string`);
        }
      }
    }
  }
  if (payload.modelCovered !== null && typeof payload.modelCovered !== 'boolean') {
    errors.push('modelCovered must be boolean or null');
  }
  if (typeof payload.funding !== 'string' || !VALID_FUNDING.has(payload.funding)) {
    errors.push('funding must be coding_plan|wallet|gateway');
  }
  if (
    payload.fundingCheck !== undefined
    && (typeof payload.fundingCheck !== 'string' || !VALID_FUNDING_CHECK.has(payload.fundingCheck))
  ) {
    errors.push('fundingCheck must be available|insufficient|unknown');
  }
  if (payload.billingMode !== undefined && payload.billingMode !== 'shared') {
    errors.push('billingMode must be shared');
  }
  if (
    payload.taskCheck !== undefined
    && (typeof payload.taskCheck !== 'string' || !VALID_TASK_CHECK.has(payload.taskCheck))
  ) {
    errors.push('taskCheck invalid');
  }
  if (payload.taskCapacity !== undefined && payload.taskCapacity !== null) {
    if (
      !isPlainObject(payload.taskCapacity)
      || typeof payload.taskCapacity.running !== 'number'
      || typeof payload.taskCapacity.limit !== 'number'
      || typeof payload.taskCapacity.available !== 'boolean'
    ) {
      errors.push('taskCapacity invalid');
    }
  }
  if (options?.requireDailyQuota || payload.dailyQuota !== undefined) {
    if (!isPlainObject(payload.dailyQuota)) {
      errors.push('dailyQuota must be an object');
    } else {
      const dq = payload.dailyQuota;
      if (typeof dq.limitTokens !== 'number' || dq.limitTokens < 0) errors.push('dailyQuota.limitTokens invalid');
      if (typeof dq.usedTokens !== 'number' || dq.usedTokens < 0) errors.push('dailyQuota.usedTokens invalid');
      if (typeof dq.remainingTokens !== 'number' || dq.remainingTokens < 0) {
        errors.push('dailyQuota.remainingTokens invalid');
      }
      if (typeof dq.resetsAt !== 'string' || !ISO_DATETIME_RE.test(dq.resetsAt)) {
        errors.push('dailyQuota.resetsAt must be ISO UTC datetime');
      }
      if (typeof dq.enforced !== 'boolean') errors.push('dailyQuota.enforced must be boolean');
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Runtime structural validator mirroring `workspaceUsageSummaryResponseSchema`.
 */
export function validateUsageSummaryContract(payload: unknown): ContractValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(payload)) {
    return { valid: false, errors: ['payload must be an object'] };
  }
  if (typeof payload.workspaceId !== 'string' || payload.workspaceId.length === 0) {
    errors.push('workspaceId must be non-empty string');
  }
  if (payload.source !== 'doris' && payload.source !== 'postgres') {
    errors.push('source must be doris|postgres');
  }
  if (!isPlainObject(payload.summary)) {
    errors.push('summary must be an object');
  } else {
    const fields = [
      'totalRequests',
      'inputTokens',
      'outputTokens',
      'cacheReadTokens',
      'cacheWriteTokens',
      'totalTokens',
      'activeModelsCount',
    ] as const;
    for (const field of fields) {
      const v = payload.summary[field];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
        errors.push(`summary.${field} must be non-negative int`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

function nextUtcMidnightIso(now = new Date()): string {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0));
  return next.toISOString();
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length === 0) return null;
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(payload)),
    ...extraHeaders,
  });
  res.end(payload);
}

function normalizeHeaders(headers: IncomingMessage['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (Array.isArray(value)) out[key.toLowerCase()] = value.join(', ');
    else if (typeof value === 'string') out[key.toLowerCase()] = value;
  }
  return out;
}

export async function createFakeAmrBillingServer(options?: {
  port?: number;
  host?: string;
  initialScenario?: FakeAmrScenarioConfig;
}): Promise<FakeAmrBillingServer> {
  const host = options?.host ?? '127.0.0.1';
  const requestedPort = options?.port ?? 0;

  let defaultScenario: FakeAmrScenarioConfig = options?.initialScenario
    ? { ...options.initialScenario }
    : { scenario: 'B-1' };
  const workspaceScenarios = new Map<string, FakeAmrScenarioConfig>();

  let preflightCount = 0;
  let summaryCount = 0;
  let completionsCount = 0;
  let outboundTotal = 0;
  let replayedRequestIds = 0;

  const requests: CapturedAmrRequest[] = [];
  const ledgerByRequestId = new Map<string, AmrBillingLedgerEntry>();
  const cachedResponsesByRequestId = new Map<string, Record<string, unknown>>();
  const events: AmrBillingEvent[] = [];
  const headerViolations: FakeAmrState['headerViolations'] = [];
  const usageByWorkspace = new Map<
    string,
    {
      totalRequests: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      totalTokens: number;
      models: Set<string>;
    }
  >();

  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  const getUsage = (workspaceId: string) => {
    let rec = usageByWorkspace.get(workspaceId);
    if (!rec) {
      rec = {
        totalRequests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        models: new Set<string>(),
      };
      usageByWorkspace.set(workspaceId, rec);
    }
    return rec;
  };

  const resolveScenario = (workspaceId?: string): FakeAmrScenarioConfig => {
    if (workspaceId && workspaceScenarios.has(workspaceId)) {
      return workspaceScenarios.get(workspaceId)!;
    }
    return defaultScenario;
  };

  const buildDailyQuota = (workspaceId: string, cfg: FakeAmrScenarioConfig): DailyQuotaSnapshot => {
    const usage = getUsage(workspaceId);
    const defaultLimit = cfg.scenario === 'B-2' ? 10_000 : 1_000_000;
    const limitTokens = cfg.dailyQuota?.limitTokens ?? defaultLimit;
    const usedTokens = cfg.dailyQuota?.usedTokens
      ?? (cfg.scenario === 'B-2' ? limitTokens : usage.totalTokens);
    const remainingTokens = cfg.dailyQuota?.remainingTokens ?? Math.max(0, limitTokens - usedTokens);
    return {
      limitTokens,
      usedTokens,
      remainingTokens,
      resetsAt: cfg.dailyQuota?.resetsAt ?? nextUtcMidnightIso(),
      enforced: cfg.dailyQuota?.enforced ?? true,
    };
  };

  const buildPaidPreflight = (
    workspaceId: string,
    workspaceMemberId: string,
    modelId: string | null,
    cfg: FakeAmrScenarioConfig,
  ): BillingPreflightResponse => {
    const now = new Date();
    const generatedAt = now.toISOString();
    const validUntil = new Date(now.getTime() + 60_000).toISOString();
    const tier = cfg.tier !== undefined ? cfg.tier : 'plus';
    const dailyQuota = buildDailyQuota(workspaceId, cfg);
    const limitByTier: Record<string, number> = { go: 10, plus: 20, pro: 30, max: 50 };
    const taskLimit = tier ? (limitByTier[tier] ?? 20) : 20;

    return {
      schemaVersion: 1,
      workspaceId,
      workspaceMemberId,
      modelId,
      generatedAt,
      fundingSnapshot: {
        observedAt: generatedAt,
        validUntil,
      },
      balanceUsd: cfg.balanceUsd ?? '125.50',
      codingPlan: {
        workspaceId,
        generatedAt,
        eligible: tier !== null,
        tier,
        windows: tier
          ? [
              {
                policyId: `policy-5h-${tier}`,
                durationSeconds: 18_000,
                resetMode: 'activity_triggered',
                usedCredits: '2500',
                limitCredits: '100000',
                remainingCredits: '97500',
                windowStart: new Date(now.getTime() - 3600_000).toISOString(),
                resetsAt: new Date(now.getTime() + 4 * 3600_000).toISOString(),
              },
            ]
          : [],
      },
      modelCovered: true,
      funding: tier ? 'coding_plan' : 'wallet',
      fundingCheck: 'available',
      billingMode: 'shared',
      taskCheck: 'ready',
      taskCapacity: {
        running: 0,
        limit: taskLimit,
        available: true,
      },
      dailyQuota,
    };
  };

  const recordRequest = (
    req: IncomingMessage,
    parsedUrl: URL,
    headers: Record<string, string>,
    body: unknown,
    statusCode: number,
    scenario: FakeAmrScenarioId,
  ): CapturedAmrRequest => {
    const authHeader = headers.authorization ?? '';
    const hasAuthorizationBearer = /^bearer\s+/i.test(authHeader.trim());
    const hasInternalToken = Boolean(headers['x-internal-token']?.trim());
    const id = randomUUID();
    const entry: CapturedAmrRequest = {
      id,
      timestamp: new Date().toISOString(),
      method: req.method ?? 'GET',
      path: parsedUrl.pathname,
      query: Object.fromEntries(parsedUrl.searchParams.entries()),
      headers,
      hasAuthorizationBearer,
      hasInternalToken,
      body,
      statusCode,
      scenario,
    };
    requests.push(entry);
    if (hasAuthorizationBearer && parsedUrl.pathname.startsWith('/api/v1/workspaces/')) {
      headerViolations.push({
        requestId: id,
        path: parsedUrl.pathname,
        timestamp: entry.timestamp,
        authorizationHeader: authHeader,
      });
    }
    return entry;
  };

  const setScenario = (config: FakeAmrScenarioConfig): void => {
    if (config.workspaceId) {
      workspaceScenarios.set(config.workspaceId, { ...config });
    } else {
      defaultScenario = { ...config };
    }
  };

  const reset = (): void => {
    defaultScenario = { scenario: 'B-1' };
    workspaceScenarios.clear();
    preflightCount = 0;
    summaryCount = 0;
    completionsCount = 0;
    outboundTotal = 0;
    replayedRequestIds = 0;
    requests.length = 0;
    ledgerByRequestId.clear();
    cachedResponsesByRequestId.clear();
    events.length = 0;
    headerViolations.length = 0;
    usageByWorkspace.clear();
  };

  const getState = (): FakeAmrState => {
    const usageRecord: FakeAmrState['usageByWorkspace'] = {};
    for (const [wsId, rec] of usageByWorkspace.entries()) {
      usageRecord[wsId] = {
        totalRequests: rec.totalRequests,
        inputTokens: rec.inputTokens,
        outputTokens: rec.outputTokens,
        cacheReadTokens: rec.cacheReadTokens,
        cacheWriteTokens: rec.cacheWriteTokens,
        totalTokens: rec.totalTokens,
        models: [...rec.models],
      };
    }
    return {
      defaultScenario: { ...defaultScenario },
      workspaceScenarios: Object.fromEntries(
        [...workspaceScenarios.entries()].map(([k, v]) => [k, { ...v }]),
      ),
      counts: {
        preflight: preflightCount,
        summary: summaryCount,
        completions: completionsCount,
        outboundTotal,
        chargedLedgerEntries: ledgerByRequestId.size,
        replayedRequestIds,
      },
      requests: requests.map((r) => ({ ...r, headers: { ...r.headers }, query: { ...r.query } })),
      ledger: [...ledgerByRequestId.values()].map((e) => ({ ...e })),
      events: events.map((e) => ({ ...e, dailyQuota: { ...e.dailyQuota } })),
      headerViolations: headerViolations.map((v) => ({ ...v })),
      usageByWorkspace: usageRecord,
    };
  };

  const applyTimeoutScenario = (
    req: IncomingMessage,
    res: ServerResponse,
    cfg: FakeAmrScenarioConfig,
    onDone: () => void,
  ): void => {
    if (cfg.destroySocket) {
      req.socket.destroy();
      return;
    }
    const delayMs = Math.max(50, cfg.delayMs ?? 5000);
    const timer = setTimeout(() => {
      activeTimers.delete(timer);
      if (!res.writableEnded && !req.destroyed) {
        onDone();
      }
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    activeTimers.add(timer);
    req.once('close', () => {
      clearTimeout(timer);
      activeTimers.delete(timer);
    });
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const parsedUrl = new URL(req.url ?? '/', `http://${host}`);
      const method = (req.method ?? 'GET').toUpperCase();
      const headers = normalizeHeaders(req.headers);

      // Control Plane endpoints
      if (method === 'POST' && parsedUrl.pathname === '/_control/scenario') {
        const body = await readJsonBody(req);
        if (!isPlainObject(body) || typeof body.scenario !== 'string') {
          sendJson(res, 400, { error: 'scenario is required' });
          return;
        }
        setScenario(body as unknown as FakeAmrScenarioConfig);
        sendJson(res, 200, { ok: true, active: body });
        return;
      }

      if (method === 'GET' && parsedUrl.pathname === '/_control/state') {
        sendJson(res, 200, getState());
        return;
      }

      if (method === 'POST' && parsedUrl.pathname === '/_control/reset') {
        reset();
        sendJson(res, 200, { ok: true });
        return;
      }

      // 1. GET /api/v1/workspaces/:workspaceId/billing/preflight (and /funding-check alias)
      const preflightMatch = /^\/api\/v1\/workspaces\/([^/]+)\/billing\/(preflight|funding-check)$/.exec(
        parsedUrl.pathname,
      );
      if (method === 'GET' && preflightMatch) {
        const workspaceId = decodeURIComponent(preflightMatch[1]!);
        const workspaceMemberId = headers['x-workspace-member-id'] || 'wm-sim-owner';
        const modelId = parsedUrl.searchParams.get('modelId') ?? parsedUrl.searchParams.get('model') ?? null;
        const cfg = resolveScenario(workspaceId);
        preflightCount += 1;
        outboundTotal += 1;

        const targetMatches = !cfg.target || cfg.target === 'all' || cfg.target === 'preflight';

        if (cfg.scenario === 'B-6' && targetMatches) {
          recordRequest(req, parsedUrl, headers, null, 504, cfg.scenario);
          applyTimeoutScenario(req, res, cfg, () => {
            sendJson(res, 504, { error: { code: 'gateway_timeout', message: 'Simulated read timeout' } });
          });
          return;
        }

        if (cfg.scenario === 'B-5' && targetMatches) {
          const status = cfg.statusCode === 504 ? 504 : 502;
          const retryAfterMs = cfg.retryAfterMs ?? 1500;
          recordRequest(req, parsedUrl, headers, null, status, cfg.scenario);
          sendJson(res, status, {
            error: {
              code: status === 504 ? 'upstream_timeout' : 'upstream_bad_gateway',
              message: 'Simulated AMR upstream failure',
              retry_after_ms: retryAfterMs,
            },
            retry_after_ms: retryAfterMs,
          });
          return;
        }

        if (cfg.scenario === 'B-2') {
          const dailyQuota = buildDailyQuota(workspaceId, {
            ...cfg,
            dailyQuota: {
              limitTokens: cfg.dailyQuota?.limitTokens ?? 10_000,
              usedTokens: cfg.dailyQuota?.usedTokens ?? (cfg.dailyQuota?.limitTokens ?? 10_000),
              remainingTokens: cfg.dailyQuota?.remainingTokens ?? 0,
              enforced: cfg.dailyQuota?.enforced ?? true,
              resetsAt: cfg.dailyQuota?.resetsAt ?? nextUtcMidnightIso(),
            },
          });
          events.push({
            type: 'usage_limit_exceeded',
            workspaceId,
            code: 'usage_limit_exceeded',
            timestamp: new Date().toISOString(),
            dailyQuota,
            path: parsedUrl.pathname,
          });
          const status = cfg.statusCode ?? 422;
          recordRequest(req, parsedUrl, headers, null, status, cfg.scenario);
          if (status === 200) {
            const payload = buildPaidPreflight(workspaceId, workspaceMemberId, modelId, cfg);
            payload.dailyQuota = dailyQuota;
            sendJson(res, 200, payload);
            return;
          }
          sendJson(res, status, {
            code: 'usage_limit_exceeded',
            error: {
              code: 'usage_limit_exceeded',
              message: 'Workspace daily token limit exceeded',
            },
            schemaVersion: 1,
            workspaceId,
            dailyQuota,
          });
          return;
        }

        if (cfg.scenario === 'B-3') {
          recordRequest(req, parsedUrl, headers, null, 402, cfg.scenario);
          sendJson(res, 402, {
            code: 'insufficient_balance',
            error: {
              code: 'insufficient_balance',
              message: 'Insufficient workspace wallet balance',
              retryable: false,
            },
            workspaceId,
            balanceUsd: cfg.balanceUsd ?? '0.00',
            fundingCheck: 'insufficient',
            taskCheck: 'insufficient',
          });
          return;
        }

        if (cfg.scenario === 'B-4') {
          recordRequest(req, parsedUrl, headers, null, 403, cfg.scenario);
          sendJson(res, 403, {
            code: 'free_workspace_not_eligible',
            error: {
              code: 'free_workspace_not_eligible',
              message: 'Free workspaces are not eligible for cloud channel execution',
              retryable: false,
            },
            workspaceId,
            taskCheck: 'model_denied',
            codingPlan: {
              workspaceId,
              generatedAt: new Date().toISOString(),
              eligible: false,
              tier: null,
              windows: [],
            },
          });
          return;
        }

        if (cfg.scenario === 'B-7') {
          recordRequest(req, parsedUrl, headers, null, 200, cfg.scenario);
          // Deliberately drifted contract: omits schemaVersion, wrong balanceUsd type, unknown funding enum.
          sendJson(res, 200, {
            workspace_id: workspaceId,
            balanceUsd: 125.5,
            funding: 'legacy_unrecognized_mode',
            unexpectedField: true,
          });
          return;
        }

        if (cfg.scenario === 'B-8') {
          const authHeader = headers.authorization ?? '';
          const hasBearer = /^bearer\s+/i.test(authHeader.trim());
          if (hasBearer && cfg.rejectBearer) {
            recordRequest(req, parsedUrl, headers, null, 400, cfg.scenario);
            sendJson(res, 400, {
              error: {
                code: 'forbidden_bearer_header',
                message: 'AMR internal billing requests must use x-internal-token, never Authorization: Bearer',
              },
            });
            return;
          }
          const payload = buildPaidPreflight(workspaceId, workspaceMemberId, modelId, cfg);
          recordRequest(req, parsedUrl, headers, null, 200, cfg.scenario);
          sendJson(res, 200, payload);
          return;
        }

        // Default B-1: paid workspace allow
        const payload = buildPaidPreflight(workspaceId, workspaceMemberId, modelId, cfg);
        recordRequest(req, parsedUrl, headers, null, 200, cfg.scenario);
        sendJson(res, 200, payload);
        return;
      }

      // 2. GET /api/v1/workspaces/:workspaceId/billing/usage/summary
      const summaryMatch = /^\/api\/v1\/workspaces\/([^/]+)\/billing\/usage\/summary$/.exec(
        parsedUrl.pathname,
      );
      if (method === 'GET' && summaryMatch) {
        const workspaceId = decodeURIComponent(summaryMatch[1]!);
        const cfg = resolveScenario(workspaceId);
        summaryCount += 1;
        outboundTotal += 1;

        const usage = getUsage(workspaceId);
        const response: WorkspaceUsageSummaryResponse = {
          workspaceId,
          source: 'doris',
          summary: {
            totalRequests: usage.totalRequests,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
            totalTokens: usage.totalTokens,
            activeModelsCount: usage.models.size,
          },
        };
        recordRequest(req, parsedUrl, headers, null, 200, cfg.scenario);
        sendJson(res, 200, response);
        return;
      }

      // 3. POST /v1/chat/completions (Mock AMR Model Gateway, OpenAI-compatible)
      if (method === 'POST' && parsedUrl.pathname === '/v1/chat/completions') {
        const body = await readJsonBody(req);
        const bodyObj = isPlainObject(body) ? body : {};
        const metadata = isPlainObject(bodyObj.metadata) ? bodyObj.metadata : {};
        const workspaceId =
          headers['x-workspace-id']
          || (typeof metadata.workspaceId === 'string' ? metadata.workspaceId : '')
          || (typeof bodyObj.workspace_id === 'string' ? bodyObj.workspace_id : '')
          || 'ws-default';
        const requestId =
          headers['x-request-id']
          || headers['idempotency-key']
          || headers['x-idempotency-key']
          || (typeof bodyObj.request_id === 'string' ? bodyObj.request_id : '')
          || (typeof metadata.requestId === 'string' ? metadata.requestId : '')
          || `req-${randomUUID()}`;
        const model = typeof bodyObj.model === 'string' && bodyObj.model.trim() ? bodyObj.model.trim() : 'gpt-4.1-mini';

        const cfg = resolveScenario(workspaceId);
        completionsCount += 1;
        outboundTotal += 1;
        const targetMatches = !cfg.target || cfg.target === 'all' || cfg.target === 'completions';

        if (cfg.scenario === 'B-6' && targetMatches) {
          recordRequest(req, parsedUrl, headers, body, 504, cfg.scenario);
          applyTimeoutScenario(req, res, cfg, () => {
            sendJson(res, 504, { error: { code: 'gateway_timeout', message: 'Simulated completion read timeout' } });
          });
          return;
        }

        if (cfg.scenario === 'B-5' && targetMatches) {
          const status = cfg.statusCode === 504 ? 504 : 502;
          const retryAfterMs = cfg.retryAfterMs ?? 1500;
          recordRequest(req, parsedUrl, headers, body, status, cfg.scenario);
          sendJson(res, status, {
            error: {
              code: status === 504 ? 'upstream_timeout' : 'upstream_bad_gateway',
              message: 'Simulated Model Gateway 5xx failure',
              retry_after_ms: retryAfterMs,
            },
            retry_after_ms: retryAfterMs,
          });
          return;
        }

        if (cfg.scenario === 'B-2') {
          const dailyQuota = buildDailyQuota(workspaceId, {
            ...cfg,
            dailyQuota: {
              limitTokens: cfg.dailyQuota?.limitTokens ?? 10_000,
              usedTokens: cfg.dailyQuota?.usedTokens ?? (cfg.dailyQuota?.limitTokens ?? 10_000),
              remainingTokens: cfg.dailyQuota?.remainingTokens ?? 0,
              enforced: true,
              resetsAt: cfg.dailyQuota?.resetsAt ?? nextUtcMidnightIso(),
            },
          });
          events.push({
            type: 'usage_limit_exceeded',
            workspaceId,
            code: 'usage_limit_exceeded',
            timestamp: new Date().toISOString(),
            dailyQuota,
            path: parsedUrl.pathname,
          });
          recordRequest(req, parsedUrl, headers, body, 422, cfg.scenario);
          sendJson(res, 422, {
            code: 'usage_limit_exceeded',
            error: { code: 'usage_limit_exceeded', message: 'Workspace daily token limit exceeded' },
            dailyQuota,
          });
          return;
        }

        if (cfg.scenario === 'B-3') {
          recordRequest(req, parsedUrl, headers, body, 402, cfg.scenario);
          sendJson(res, 402, {
            error: { code: 'insufficient_balance', message: 'Insufficient workspace balance', retryable: false },
          });
          return;
        }

        if (cfg.scenario === 'B-4') {
          recordRequest(req, parsedUrl, headers, body, 403, cfg.scenario);
          sendJson(res, 403, {
            error: { code: 'free_workspace_not_eligible', message: 'Free workspace denied', retryable: false },
          });
          return;
        }

        // Idempotency check on requestId
        const existingLedger = ledgerByRequestId.get(requestId);
        if (existingLedger) {
          existingLedger.attempts += 1;
          replayedRequestIds += 1;
          const cached = cachedResponsesByRequestId.get(requestId)!;
          recordRequest(req, parsedUrl, headers, body, 200, cfg.scenario);
          sendJson(res, 200, cached, {
            'x-idempotent-replayed': 'true',
            'x-request-id': requestId,
          });
          return;
        }

        const promptTokens = cfg.completionTokens?.promptTokens ?? 120;
        const completionTokens = cfg.completionTokens?.completionTokens ?? 48;
        const totalTokens = promptTokens + completionTokens;
        const responseId = `chatcmpl-${randomUUID().slice(0, 12)}`;

        const usage = getUsage(workspaceId);
        usage.totalRequests += 1;
        usage.inputTokens += promptTokens;
        usage.outputTokens += completionTokens;
        usage.totalTokens += totalTokens;
        usage.models.add(model);

        ledgerByRequestId.set(requestId, {
          requestId,
          workspaceId,
          model,
          promptTokens,
          completionTokens,
          totalTokens,
          chargedAt: new Date().toISOString(),
          attempts: 1,
          responseId,
        });

        const replyContent = cfg.replyContent ?? `Fake AMR completion for ${workspaceId} (${requestId})`;
        const completionPayload = {
          id: responseId,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: replyContent,
              },
              finish_reason: 'stop',
            },
          ],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: totalTokens,
          },
        };
        cachedResponsesByRequestId.set(requestId, completionPayload);
        recordRequest(req, parsedUrl, headers, body, 200, cfg.scenario);
        sendJson(res, 200, completionPayload, {
          'x-idempotent-replayed': 'false',
          'x-request-id': requestId,
        });
        return;
      }

      sendJson(res, 404, { error: 'Not found', path: parsedUrl.pathname });
    })().catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const port = addr.port;
  const baseUrl = `http://${host}:${port}`;

  return {
    port,
    baseUrl,
    setScenario,
    getState,
    reset,
    async close() {
      for (const timer of activeTimers) clearTimeout(timer);
      activeTimers.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}