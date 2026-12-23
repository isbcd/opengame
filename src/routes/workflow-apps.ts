import { randomUUID } from 'node:crypto';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  DRAMA_AD_MODEL_PRESETS,
  WORKFLOW_APP_LIMITS,
  WORKFLOW_APP_ORCHESTRATOR_KINDS,
  WORKFLOW_APP_QUEUE_SCOPES,
  WORKFLOW_APP_RUN_MODES,
  WORKFLOW_APP_UI_MODES,
  WORKFLOW_APP_VISIBILITIES,
  estimateDramaAdCost,
  workflowAppsApiPath,
  workflowAssetContentPath,
  type CreateWorkflowAppInput,
  type WorkflowAppConfig,
  type WorkflowAppOrchestratorKind,
  type WorkflowAppQueueScope,
  type WorkflowAppRunInput,
  type WorkflowAppRunMode,
  type WorkflowAppUiMode,
  type WorkflowAppVisibility,
} from '../../shared/workflow-apps.ts';
import type { AuthEnv } from '../auth/middleware.ts';
import type { Model } from '../../shared/gateway.ts';
import { assertWorkspaceWritable, hasMinRole, hasScope, type AuthContext } from '../contracts/auth.ts';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import type { StoragePort } from '../contracts/storage.ts';
import type { Database } from '../db/client.ts';
import type { Logger } from '../infra/logger.ts';
import type { MediaJobPort } from './models.ts';
import {
  WorkflowAppRunner,
  buildActorSnapshotFromAuth,
  buildInitialWorkflowRunState,
  hasLocalFfmpegBinary,
  type WorkflowAppAssetByteReader,
  type WorkflowAppLlmPort,
  type WorkflowAppStitchPort,
} from '../services/workflow-app-runner.ts';
import { createPgWorkflowAppsStore, type WorkflowAppsStore } from '../services/workflow-apps-store.ts';

export interface WorkflowAppRoutesDeps {
  readonly store: WorkflowAppsStore;
  readonly runner: WorkflowAppRunner;
  readonly storage?: Pick<StoragePort, 'getObjectBuffer'>;
  readonly readAssetBytes?: WorkflowAppAssetByteReader;
  readonly concurrencyLimit?: number;
  readonly getAuth?: (c: Context) => AuthContext | undefined;
}

function authorize(c: Context, deps: WorkflowAppRoutesDeps, write: boolean): AuthContext {
  const auth = deps.getAuth
    ? deps.getAuth(c)
    : ((c.get as (key: string) => unknown)('auth') as AuthContext | undefined);
  if (!auth?.workspaceId || !auth.userId) {
    throw new CloudError('UNAUTHORIZED', 'Authentication required', { status: 401 });
  }
  if (write) assertWorkspaceWritable(auth);
  const scope = write ? 'assets:write' : 'assets:read';
  if (!hasScope(auth, scope)) {
    throw new CloudError('INSUFFICIENT_SCOPE', `Missing required scope: ${scope}`, { status: 403 });
  }
  if (write && !hasMinRole(auth, 'editor')) {
    throw new CloudError('FORBIDDEN', 'Workspace editor role or higher is required', { status: 403 });
  }
  return auth;
}

async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new CloudError('INVALID_ARGUMENT', 'Invalid JSON request body', { status: 400 });
  }
}

async function readOptionalJson(c: Context): Promise<Record<string, unknown>> {
  try {
    const raw = await c.req.json();
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch {
    // fail-open: action endpoints such as confirm/reroll allow an empty body.
    return {};
  }
}

const tooLarge = (c: Context) => c.json({ code: 'PAYLOAD_TOO_LARGE', error: 'Request body is too large' }, 413);

function sanitizeDownloadFilename(raw: string, ext: string): string {
  const safe = raw.replace(/[^a-zA-Z0-9\u4e00-\u9fff._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80) || 'artifact';
  return `${safe}.${ext}`;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Builds a standards-compliant STORE (uncompressed) ZIP archive with UTF-8 filename flags,
 * suitable for bundling already-compressed MP4/PNG/SRT/JSON editor handoff deliverables.
 */
export function buildStoredZip(entries: readonly { readonly name: string; readonly data: Buffer }[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const checksum = crc32(data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + data.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function parseCreateAppInput(raw: unknown): CreateWorkflowAppInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CloudError('INVALID_ARGUMENT', 'Request body must be a JSON object', { status: 400 });
  }
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!name || name.length > WORKFLOW_APP_LIMITS.maxTitleChars) {
    throw new CloudError(
      'INVALID_ARGUMENT',
      `name must be 1-${WORKFLOW_APP_LIMITS.maxTitleChars} characters`,
      { status: 400 },
    );
  }
  const uiMode: WorkflowAppUiMode | undefined =
    typeof obj.uiMode === 'string' && (WORKFLOW_APP_UI_MODES as readonly string[]).includes(obj.uiMode)
      ? (obj.uiMode as WorkflowAppUiMode)
      : undefined;
  const orchestratorKind: WorkflowAppOrchestratorKind | undefined =
    typeof obj.orchestratorKind === 'string' &&
    (WORKFLOW_APP_ORCHESTRATOR_KINDS as readonly string[]).includes(obj.orchestratorKind)
      ? (obj.orchestratorKind as WorkflowAppOrchestratorKind)
      : undefined;
  const visibility: WorkflowAppVisibility | undefined =
    typeof obj.visibility === 'string' && (WORKFLOW_APP_VISIBILITIES as readonly string[]).includes(obj.visibility)
      ? (obj.visibility as WorkflowAppVisibility)
      : undefined;

  const config =
    obj.config && typeof obj.config === 'object' && !Array.isArray(obj.config)
      ? (obj.config as WorkflowAppConfig)
      : undefined;

  if (config?.steps && config.steps.length > WORKFLOW_APP_LIMITS.maxCustomSteps) {
    throw new CloudError(
      'INVALID_ARGUMENT',
      `A workflow app may define at most ${WORKFLOW_APP_LIMITS.maxCustomSteps} steps`,
      { status: 400 },
    );
  }
  if (config?.fields && config.fields.length > WORKFLOW_APP_LIMITS.maxCustomFields) {
    throw new CloudError(
      'INVALID_ARGUMENT',
      `A workflow app may define at most ${WORKFLOW_APP_LIMITS.maxCustomFields} fields`,
      { status: 400 },
    );
  }

  return {
    slug: typeof obj.slug === 'string' ? obj.slug : undefined,
    name,
    headline: typeof obj.headline === 'string' ? obj.headline : undefined,
    subtitle: typeof obj.subtitle === 'string' ? obj.subtitle : undefined,
    category: typeof obj.category === 'string' ? obj.category : undefined,
    uiMode,
    orchestratorKind,
    designShareSlug: typeof obj.designShareSlug === 'string' ? obj.designShareSlug.trim() || null : null,
    visibility,
    config,
  };
}

function normalizeRequestedModelId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const bare = trimmed.includes(':') ? trimmed.slice(trimmed.indexOf(':') + 1).trim() : trimmed;
  return bare ? bare.slice(0, 120) : undefined;
}

function parseCreateBatchInput(raw: unknown): {
  mode: WorkflowAppRunMode;
  modelPresetId?: string;
  imageModel?: string;
  videoModel?: string;
  adaptationNote: string;
  items: WorkflowAppRunInput[];
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CloudError('INVALID_ARGUMENT', 'Request body must be a JSON object', { status: 400 });
  }
  const obj = raw as Record<string, unknown>;
  const mode: WorkflowAppRunMode =
    typeof obj.mode === 'string' && (WORKFLOW_APP_RUN_MODES as readonly string[]).includes(obj.mode)
      ? (obj.mode as WorkflowAppRunMode)
      : 'auto';
  const modelPresetId =
    typeof obj.modelPresetId === 'string' && obj.modelPresetId.trim() ? obj.modelPresetId.trim() : undefined;
  const imageModel = normalizeRequestedModelId(obj.imageModel);
  const videoModel = normalizeRequestedModelId(obj.videoModel);
  const adaptationNote =
    typeof obj.adaptationNote === 'string'
      ? obj.adaptationNote.trim().slice(0, WORKFLOW_APP_LIMITS.maxNoteChars)
      : '';

  const rawItems = Array.isArray(obj.items)
    ? obj.items
    : obj.input && typeof obj.input === 'object'
      ? [obj.input]
      : typeof obj.title === 'string' || typeof obj.script === 'string' || (obj.values && typeof obj.values === 'object')
        ? [obj]
        : [];

  if (rawItems.length === 0 || rawItems.length > WORKFLOW_APP_LIMITS.maxBatchItems) {
    throw new CloudError(
      'INVALID_ARGUMENT',
      `items must contain 1-${WORKFLOW_APP_LIMITS.maxBatchItems} batch entries`,
      { status: 400 },
    );
  }

  const items: WorkflowAppRunInput[] = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const entry = rawItems[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new CloudError('INVALID_ARGUMENT', `items[${i}] must be an object`, { status: 400 });
    }
    const item = entry as Record<string, unknown>;
    const rawScript = typeof item.script === 'string' ? item.script.trim() : undefined;
    if (rawScript && rawScript.length > WORKFLOW_APP_LIMITS.maxScriptChars) {
      throw new CloudError(
        'INVALID_ARGUMENT',
        `items[${i}].script exceeds ${WORKFLOW_APP_LIMITS.maxScriptChars} characters`,
        { status: 400 },
      );
    }
    const values: Record<string, string> | undefined =
      item.values && typeof item.values === 'object' && !Array.isArray(item.values)
        ? Object.fromEntries(
            Object.entries(item.values as Record<string, unknown>)
              .filter(([, v]) => typeof v === 'string' || typeof v === 'number')
              .map(([k, v]) => [k, String(v).slice(0, WORKFLOW_APP_LIMITS.maxNoteChars)]),
          )
        : undefined;
    const itemNote =
      typeof item.adaptationNote === 'string' && item.adaptationNote.trim()
        ? item.adaptationNote.trim().slice(0, WORKFLOW_APP_LIMITS.maxNoteChars)
        : adaptationNote;
    const itemModelPreset =
      typeof item.modelPresetId === 'string' && item.modelPresetId.trim()
        ? item.modelPresetId.trim()
        : modelPresetId;
    const itemImageModel = normalizeRequestedModelId(item.imageModel) ?? imageModel;
    const itemVideoModel = normalizeRequestedModelId(item.videoModel) ?? videoModel;
    const title =
      (typeof item.title === 'string' && item.title.trim()
        ? item.title.trim()
        : rawScript?.split(/\r?\n/)[0]?.trim() || `Batch Item ${i + 1}`
      ).slice(0, WORKFLOW_APP_LIMITS.maxTitleChars);

    items.push({
      title,
      ...(rawScript ? { script: rawScript } : {}),
      ...(itemNote ? { adaptationNote: itemNote } : {}),
      ...(itemModelPreset ? { modelPresetId: itemModelPreset } : {}),
      ...(itemImageModel ? { imageModel: itemImageModel } : {}),
      ...(itemVideoModel ? { videoModel: itemVideoModel } : {}),
      ...(values ? { values } : {}),
    });
  }

  return { mode, modelPresetId, imageModel, videoModel, adaptationNote, items };
}

/**
 * Hono routes mounted at `/motion-api/apps`.
 * Every run and batch is persisted in PostgreSQL and driven by `WorkflowAppRunner` on the server,
 * so closing or refreshing the browser never interrupts an active 24h batch.
 */
export function createWorkflowAppRoutes(deps: WorkflowAppRoutesDeps): Hono {
  const app = new Hono();
  const owner = (auth: AuthContext) => ({ workspaceId: auth.workspaceId, userId: auth.userId });

  app.use('*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'private, no-store');
  });

  app.onError((error, c) => {
    if (isCloudError(error)) {
      c.header('Cache-Control', 'private, no-store');
      return c.json(error.toJSON(), error.status as ContentfulStatusCode);
    }
    throw error;
  });

  app.get('/', async (c) => {
    const auth = authorize(c, deps, false);
    const apps = await deps.store.listApps(auth.workspaceId);
    return c.json({ apps }, 200);
  });

  app.post('/', bodyLimit({ maxSize: 256 * 1024, onError: tooLarge }), async (c) => {
    const auth = authorize(c, deps, true);
    const input = parseCreateAppInput(await readJson(c));
    const created = await deps.store.createApp(owner(auth), input);
    return c.json({ app: created, sharePath: `/apps/${created.slug}` }, 201);
  });

  app.get('/:slug', async (c) => {
    const auth = authorize(c, deps, false);
    const slug = c.req.param('slug');
    const found = await deps.store.getApp(slug, auth.workspaceId);
    if (!found) throw new CloudError('NOT_FOUND', `Workflow app "${slug}" not found`, { status: 404 });
    return c.json({ app: found }, 200);
  });

  app.get('/:slug/bootstrap', async (c) => {
    const auth = authorize(c, deps, false);
    const slug = c.req.param('slug');
    const found = await deps.store.getApp(slug, auth.workspaceId);
    if (!found) throw new CloudError('NOT_FOUND', `Workflow app "${slug}" not found`, { status: 404 });
    const runs = await deps.store.listRuns(owner(auth), slug, { limit: WORKFLOW_APP_LIMITS.maxRunsListed, scope: 'team' });
    const startOfDayMs = new Date().setHours(0, 0, 0, 0);
    const activeRuns = runs.filter((r) => r.status === 'running' || r.status === 'queued').length;
    const todayCompleted = runs.filter((r) => r.status === 'succeeded' && r.updatedAtMs >= startOfDayMs).length;
    return c.json(
      {
        bootstrap: {
          workspaceId: auth.workspaceId,
          userId: auth.userId,
          role: auth.role,
          concurrencyLimit: deps.concurrencyLimit ?? 3,
          activeRuns,
          todayCompleted,
          modelPresets: DRAMA_AD_MODEL_PRESETS,
        },
      },
      200,
    );
  });

  app.post('/:slug/estimate', bodyLimit({ maxSize: 32 * 1024, onError: tooLarge }), async (c) => {
    const auth = authorize(c, deps, false);
    const slug = c.req.param('slug');
    const found = await deps.store.getApp(slug, auth.workspaceId);
    if (!found) throw new CloudError('NOT_FOUND', `Workflow app "${slug}" not found`, { status: 404 });
    const body = await readOptionalJson(c);
    const mode: WorkflowAppRunMode =
      typeof body.mode === 'string' && (WORKFLOW_APP_RUN_MODES as readonly string[]).includes(body.mode)
        ? (body.mode as WorkflowAppRunMode)
        : 'confirm_turnaround';
    const count = typeof body.count === 'number' && Number.isFinite(body.count) ? body.count : 1;
    const modelPresetId = typeof body.modelPresetId === 'string' ? body.modelPresetId : undefined;
    return c.json({ estimate: estimateDramaAdCost({ modelPresetId, mode, count }) }, 200);
  });

  app.get('/:slug/runs', async (c) => {
    const auth = authorize(c, deps, false);
    const slug = c.req.param('slug');
    const found = await deps.store.getApp(slug, auth.workspaceId);
    if (!found) throw new CloudError('NOT_FOUND', `Workflow app "${slug}" not found`, { status: 404 });
    const limitParam = Number(c.req.query('limit') ?? 50);
    const limit = Number.isFinite(limitParam) ? limitParam : 50;
    const rawScope = c.req.query('scope');
    const scope: WorkflowAppQueueScope =
      rawScope && (WORKFLOW_APP_QUEUE_SCOPES as readonly string[]).includes(rawScope)
        ? (rawScope as WorkflowAppQueueScope)
        : 'team';
    const runs = await deps.store.listRuns(owner(auth), slug, { limit, scope });
    return c.json({ runs }, 200);
  });

  app.post('/:slug/runs', bodyLimit({ maxSize: 2 * 1024 * 1024, onError: tooLarge }), async (c) => {
    const auth = authorize(c, deps, true);
    const slug = c.req.param('slug');
    const found = await deps.store.getApp(slug, auth.workspaceId);
    if (!found) throw new CloudError('NOT_FOUND', `Workflow app "${slug}" not found`, { status: 404 });

    const { mode, items } = parseCreateBatchInput(await readJson(c));
    const batchId = `batch_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const actorSnapshot = buildActorSnapshotFromAuth(auth);

    const createdRuns = await deps.store.createRuns(
      owner(auth),
      items.map((item) => ({
        batchId,
        appSlug: slug,
        title: item.title,
        mode,
        input: item,
        state: buildInitialWorkflowRunState(found, mode),
        actorSnapshot,
      })),
    );

    deps.runner.nudge();
    return c.json({ batchId, runs: createdRuns }, 201);
  });

  app.post('/:slug/runs/approve-batch', bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }), async (c) => {
    const auth = authorize(c, deps, true);
    const slug = c.req.param('slug');
    const found = await deps.store.getApp(slug, auth.workspaceId);
    if (!found) throw new CloudError('NOT_FOUND', `Workflow app "${slug}" not found`, { status: 404 });
    const body = await readOptionalJson(c);
    const runIds = Array.isArray(body.runIds)
      ? body.runIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : undefined;
    const feedback = typeof body.feedback === 'string' ? body.feedback : undefined;
    const runs = await deps.store.confirmRunsBatch(owner(auth), slug, runIds, feedback);
    if (runs.length > 0) deps.runner.nudge();
    return c.json({ approvedCount: runs.length, runs }, 200);
  });

  app.get('/:slug/runs/:runId', async (c) => {
    const auth = authorize(c, deps, false);
    const run = await deps.store.getRun(owner(auth), c.req.param('slug'), c.req.param('runId'));
    if (!run) throw new CloudError('NOT_FOUND', 'Workflow run not found', { status: 404 });
    return c.json({ run }, 200);
  });

  app.post('/:slug/runs/:runId/confirm', bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }), async (c) => {
    const auth = authorize(c, deps, true);
    const body = await readOptionalJson(c);
    const feedback = typeof body.feedback === 'string' ? body.feedback : undefined;
    const updated = await deps.store.confirmRunCheckpoint(
      owner(auth),
      c.req.param('slug'),
      c.req.param('runId'),
      feedback,
    );
    if (!updated) throw new CloudError('NOT_FOUND', 'Workflow run not found', { status: 404 });
    deps.runner.nudge();
    return c.json({ run: updated }, 200);
  });

  app.post('/:slug/runs/:runId/retry-stitch', async (c) => {
    const auth = authorize(c, deps, true);
    const updated = await deps.store.retryStitch(owner(auth), c.req.param('slug'), c.req.param('runId'));
    if (!updated) throw new CloudError('NOT_FOUND', 'Workflow run not found', { status: 404 });
    deps.runner.nudge();
    return c.json({ run: updated }, 200);
  });

  app.post('/:slug/runs/:runId/reroll-cast', bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }), async (c) => {
    const auth = authorize(c, deps, true);
    const body = await readOptionalJson(c);
    const adjustPrompt =
      typeof body.adjustPrompt === 'string'
        ? body.adjustPrompt
        : typeof body.feedback === 'string'
          ? body.feedback
          : undefined;
    const updated = await deps.store.rerollTurnaround(
      owner(auth),
      c.req.param('slug'),
      c.req.param('runId'),
      adjustPrompt,
    );
    if (!updated) throw new CloudError('NOT_FOUND', 'Workflow run not found', { status: 404 });
    deps.runner.nudge();
    return c.json({ run: updated }, 200);
  });

  app.post('/:slug/runs/:runId/retry-stitch', async (c) => {
    const auth = authorize(c, deps, true);
    const updated = await deps.store.retryStitch(owner(auth), c.req.param('slug'), c.req.param('runId'));
    if (!updated) throw new CloudError('NOT_FOUND', 'Workflow run not found', { status: 404 });
    deps.runner.nudge();
    return c.json({ run: updated }, 200);
  });

  app.post('/:slug/runs/:runId/shots/:shotIndex/reroll', bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }), async (c) => {
    const auth = authorize(c, deps, true);
    const shotIndex = Number(c.req.param('shotIndex'));
    if (!Number.isInteger(shotIndex) || shotIndex < 1 || shotIndex > 12) {
      throw new CloudError('INVALID_ARGUMENT', 'shotIndex must be an integer between 1 and 12', { status: 400 });
    }
    const body = await readOptionalJson(c);
    const adjustPrompt = typeof body.adjustPrompt === 'string' ? body.adjustPrompt : undefined;
    const rawVideoModel = typeof body.videoModel === 'string' ? body.videoModel.trim().slice(0, 120) : '';
    const videoModel = rawVideoModel || undefined;
    const retryAllFailed = body.retryAllFailed === true;
    const updated = await deps.store.rerollShot(
      owner(auth),
      c.req.param('slug'),
      c.req.param('runId'),
      shotIndex,
      adjustPrompt,
      videoModel || retryAllFailed ? { videoModel, retryAllFailed } : undefined,
    );
    if (!updated) throw new CloudError('NOT_FOUND', 'Workflow run not found', { status: 404 });
    deps.runner.nudge();
    return c.json({ run: updated }, 200);
  });

  app.post('/:slug/runs/:runId/retry-stitch', async (c) => {
    const auth = authorize(c, deps, true);
    const updated = await deps.store.retryStitch(owner(auth), c.req.param('slug'), c.req.param('runId'));
    if (!updated) throw new CloudError('NOT_FOUND', 'Workflow run not found', { status: 404 });
    deps.runner.nudge();
    return c.json({ run: updated }, 200);
  });

  app.post('/:slug/runs/:runId/clone-variants', bodyLimit({ maxSize: 64 * 1024, onError: tooLarge }), async (c) => {
    const auth = authorize(c, deps, true);
    const slug = c.req.param('slug');
    const found = await deps.store.getApp(slug, auth.workspaceId);
    if (!found) throw new CloudError('NOT_FOUND', `Workflow app "${slug}" not found`, { status: 404 });
    const source = await deps.store.getRun(owner(auth), slug, c.req.param('runId'));
    if (!source) throw new CloudError('NOT_FOUND', 'Source workflow run not found', { status: 404 });

    const body = await readOptionalJson(c);
    const rawCount = typeof body.count === 'number' && Number.isFinite(body.count) ? Math.floor(body.count) : 3;
    const count = Math.max(1, Math.min(WORKFLOW_APP_LIMITS.maxCloneVariants, rawCount));
    const scenes = Array.isArray(body.scenes)
      ? body.scenes.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim())
      : ['Late-night convenience store', 'Office pantry', 'Cozy living room'];
    const personas = Array.isArray(body.personas)
      ? body.personas.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim())
      : ['Energetic shopper', 'Witty food critic', 'Friendly neighborhood host'];
    const mode: WorkflowAppRunMode =
      typeof body.mode === 'string' && (WORKFLOW_APP_RUN_MODES as readonly string[]).includes(body.mode)
        ? (body.mode as WorkflowAppRunMode)
        : 'auto';

    const batchId = `clone_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const actorSnapshot = buildActorSnapshotFromAuth(auth);
    const variantParams = Array.from({ length: count }, (_, idx) => {
      const scene = scenes[idx % Math.max(1, scenes.length)] ?? 'Studio set';
      const persona = personas[idx % Math.max(1, personas.length)] ?? 'Lead host';
      const variantLabel = `Variant #${idx + 1} (${scene})`;
      const lockedNote = `Clone from "${source.title}". Keep original dialogue & price words verbatim. Replace setting with "${scene}" and persona with "${persona}".`;
      return {
        batchId,
        appSlug: slug,
        title: `${source.title} · #${idx + 1} ${scene}`.slice(0, WORKFLOW_APP_LIMITS.maxTitleChars),
        mode,
        input: {
          ...source.input,
          title: `${source.title} · #${idx + 1} ${scene}`.slice(0, WORKFLOW_APP_LIMITS.maxTitleChars),
          adaptationNote: lockedNote,
          clonedFromRunId: source.runId,
          variantLabel,
        },
        state: buildInitialWorkflowRunState(found, mode),
        actorSnapshot,
      };
    });

    const runs = await deps.store.createRuns(owner(auth), variantParams);
    deps.runner.nudge();
    return c.json({ batchId, runs }, 201);
  });

  app.post('/:slug/runs/:runId/cancel', async (c) => {
    const auth = authorize(c, deps, true);
    const slug = c.req.param('slug');
    const runId = c.req.param('runId');
    const existing = await deps.store.getRun(owner(auth), slug, runId);
    if (!existing) throw new CloudError('NOT_FOUND', 'Workflow run not found', { status: 404 });
    const cancelled = await deps.store.cancelRun(owner(auth), slug, runId);
    if (!cancelled) {
      throw new CloudError('VERSION_CONFLICT', `Run ${runId} is already ${existing.status}`, { status: 409 });
    }
    await deps.runner.cancelInFlightMediaJobs(auth, existing);
    return c.json({ run: cancelled }, 200);
  });

  app.get('/:slug/runs/:runId/export.zip', async (c) => {
    const auth = authorize(c, deps, false);
    const run = await deps.store.getRun(owner(auth), c.req.param('slug'), c.req.param('runId'));
    if (!run) throw new CloudError('NOT_FOUND', 'Workflow run not found', { status: 404 });

    const includeParam = c.req.query('include');
    const includeSet = includeParam
      ? new Set(includeParam.split(',').map((s) => s.trim()).filter(Boolean))
      : new Set(['clean', 'film', 'raw_clips', 'subs', 'cast', 'plan']);

    const folder = sanitizeDownloadFilename(run.title, 'pkg').replace(/\.pkg$/, '');
    const entries: { name: string; data: Buffer }[] = [];

    const loadArtifactBytes = async (slot: string): Promise<Buffer | null> => {
      const artifact = run.state.outputs[slot];
      if (!artifact) return null;
      if (artifact.storageKey && deps.storage) {
        try {
          return await deps.storage.getObjectBuffer(artifact.storageKey);
        } catch {
          // fail-open: omit missing object from ZIP archive rather than failing the whole export.
          return null;
        }
      }
      if (artifact.assetId && artifact.versionId && deps.readAssetBytes) {
        try {
          return await deps.readAssetBytes({
            auth,
            workspaceId: run.workspaceId,
            assetId: artifact.assetId,
            versionId: artifact.versionId,
          });
        } catch {
          // fail-open: omit unavailable asset blob from ZIP archive.
          return null;
        }
      }
      return null;
    };

    if (includeSet.has('clean')) {
      const bytes = await loadArtifactBytes('clean');
      if (bytes) entries.push({ name: `${folder}/clean.mp4`, data: bytes });
    }
    if (includeSet.has('film')) {
      const bytes = await loadArtifactBytes('final');
      if (bytes) entries.push({ name: `${folder}/film.mp4`, data: bytes });
    }
    if (includeSet.has('cast')) {
      const bytes = await loadArtifactBytes('turnaround');
      if (bytes) entries.push({ name: `${folder}/cast.png`, data: bytes });
    }
    if (includeSet.has('subs') && run.state.plan?.srt) {
      entries.push({ name: `${folder}/subs.srt`, data: Buffer.from(run.state.plan.srt, 'utf8') });
    }
    if (includeSet.has('plan') && run.state.plan) {
      entries.push({
        name: `${folder}/plan.json`,
        data: Buffer.from(JSON.stringify(run.state.plan, null, 2), 'utf8'),
      });
    }
    if (includeSet.has('raw_clips')) {
      for (const shot of run.state.shots ?? []) {
        const bytes = await loadArtifactBytes(shot.slot);
        if (bytes) {
          entries.push({
            name: `${folder}/raw_clips/${String(shot.index).padStart(2, '0')}.mp4`,
            data: bytes,
          });
        }
      }
    }

    if (entries.length === 0) {
      throw new CloudError('NOT_FOUND', 'No exportable artifacts are ready for this run yet', { status: 404 });
    }

    const zipBytes = buildStoredZip(entries);
    const filename = sanitizeDownloadFilename(`${run.title}_editor_handoff`, 'zip');
    return new Response(new Uint8Array(zipBytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Length': String(zipBytes.byteLength),
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'Cache-Control': 'private, no-store',
      },
    });
  });

  app.get('/:slug/runs/:runId/artifacts/:slot', async (c) => {
    const auth = authorize(c, deps, false);
    const run = await deps.store.getRun(owner(auth), c.req.param('slug'), c.req.param('runId'));
    if (!run) throw new CloudError('NOT_FOUND', 'Workflow run not found', { status: 404 });
    const slot = c.req.param('slot');
    const download = c.req.query('download') === '1';

    if (slot === 'subtitles') {
      const srt = run.state.plan?.srt;
      if (!srt) throw new CloudError('NOT_FOUND', 'Subtitle artifact not ready', { status: 404 });
      const filename = sanitizeDownloadFilename(`${run.title}_subtitles`, 'srt');
      return new Response(srt, {
        status: 200,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(filename)}`,
          'Cache-Control': 'private, no-store',
        },
      });
    }

    if (slot === 'storyboard') {
      const plan = run.state.plan;
      if (!plan) throw new CloudError('NOT_FOUND', 'Storyboard artifact not ready', { status: 404 });
      const filename = sanitizeDownloadFilename(`${run.title}_storyboard`, 'json');
      return new Response(JSON.stringify(plan, null, 2), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(filename)}`,
          'Cache-Control': 'private, no-store',
        },
      });
    }

    const artifact = run.state.outputs[slot];
    if (!artifact) throw new CloudError('NOT_FOUND', `Artifact slot "${slot}" not found`, { status: 404 });

    if (artifact.storageKey && deps.storage) {
      const bytes = await deps.storage.getObjectBuffer(artifact.storageKey);
      const ext = artifact.kind === 'video' ? 'mp4' : artifact.kind === 'image' ? 'png' : 'bin';
      const filename = sanitizeDownloadFilename(`${run.title}_${slot}`, ext);
      const total = bytes.byteLength;
      const rangeHeader = !download ? c.req.header('Range') : undefined;
      if (rangeHeader && total > 0) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
        if (match) {
          const start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2] || 0));
          const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
          if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end < total) {
            const slice = bytes.subarray(start, end + 1);
            return new Response(new Uint8Array(slice), {
              status: 206,
              headers: {
                'Content-Type': artifact.mimeType,
                'Accept-Ranges': 'bytes',
                'Content-Range': `bytes ${start}-${end}/${total}`,
                'Content-Length': String(slice.byteLength),
                'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(filename)}`,
                'Cache-Control': 'private, no-store',
              },
            });
          }
        }
      }
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          'Content-Type': artifact.mimeType,
          'Accept-Ranges': 'bytes',
          'Content-Length': String(total),
          'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(filename)}`,
          'Cache-Control': 'private, no-store',
        },
      });
    }

    if (artifact.assetId && artifact.versionId) {
      const target = workflowAssetContentPath(artifact.assetId, artifact.versionId, download);
      return c.redirect(target, 302);
    }

    throw new CloudError('NOT_FOUND', `Artifact "${slot}" has no backing storage`, { status: 404 });
  });

  return app;
}

export interface MountWorkflowAppRoutesDeps {
  readonly authenticate: MiddlewareHandler<AuthEnv>;
  readonly db: Database;
  readonly mediaJobs: Pick<MediaJobPort, 'submitGeneration' | 'getJob' | 'cancelJob'>;
  readonly listModels?: (auth: AuthContext) => Promise<readonly Model[]>;
  readonly storage?: Pick<StoragePort, 'putObject' | 'getObjectBuffer'>;
  readonly readAssetBytes?: WorkflowAppAssetByteReader;
  readonly concurrencyLimit?: number;
  readonly logger?: Logger;
  readonly store?: WorkflowAppsStore;
  readonly llm?: WorkflowAppLlmPort;
  readonly stitcher?: WorkflowAppStitchPort;
  readonly startBackgroundLoop?: boolean;
}

export function mountWorkflowAppRoutes(
  app: Hono<AuthEnv>,
  deps: MountWorkflowAppRoutesDeps,
): { readonly store: WorkflowAppsStore; readonly runner: WorkflowAppRunner; readonly stopRunner: () => Promise<void> } {
  const store = deps.store ?? createPgWorkflowAppsStore(deps.db);
  // Stateless `api` containers omit ffmpeg; hand off Stage 2B (`stitch`) to `worker-media` when unavailable locally.
  const canStitchLocally = Boolean(deps.stitcher) || hasLocalFfmpegBinary();
  const runner = new WorkflowAppRunner({
    store,
    mediaJobs: deps.mediaJobs,
    listModels: deps.listModels,
    storage: deps.storage,
    readAssetBytes: deps.readAssetBytes,
    llm: deps.llm,
    stitcher: deps.stitcher,
    logger: deps.logger,
    ...(canStitchLocally ? {} : { excludeSteps: ['stitch'] }),
  });

  const root = workflowAppsApiPath();
  app.use(root, deps.authenticate);
  app.use(`${root}/*`, deps.authenticate);
  app.route(
    root,
    createWorkflowAppRoutes({
      store,
      runner,
      storage: deps.storage,
      readAssetBytes: deps.readAssetBytes,
      concurrencyLimit: deps.concurrencyLimit,
    }),
  );

  const stopRunner = deps.startBackgroundLoop ? runner.startLoop() : async () => {};
  return { store, runner, stopRunner };
}
