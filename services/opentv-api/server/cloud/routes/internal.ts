import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import type { Pool } from 'pg';
import { z } from 'zod';
import {
  INTERNAL_SERVICE_TOKEN_HEADER,
  OPENTV_APP_PREFIX,
  type TvCanvasGraphDocument,
  type TvInternalAuthorResponse,
  type TvInternalCanvasRecord,
  type TvInternalInteractiveStoryGraph,
  type TvInternalJobRecord,
  type TvInternalProduceResponse,
  type TvInternalProjectListItem,
  type TvInternalQuoteCard,
  type TvSuperAgentCanvasSummary,
} from '../../../../../packages/opentv-contracts/index.ts';
import { digest } from '../auth/amr.ts';
import { fingerprint } from '../pilot/quotes.ts';
import { orderKey } from '../workers/gen/plan.ts';
import { channel, transport, type Transport } from '../workers/gen/queue.ts';
import { transaction } from './projects/common.ts';
import { createCanvas, createProject } from './projects/templates.ts';

function invalidInputBody(error: z.ZodError) {
  return {
    error: 'invalid_input' as const,
    issues: error.issues.slice(0, 8).map(issue => ({
      path: issue.path.join('.'),
      message: issue.message,
    })),
  };
}

function ensureNodeLabel<T extends { id: string; type?: string; data?: Record<string, unknown> }>(node: T): T {
  const data = (node.data && typeof node.data === 'object' ? { ...node.data } : {}) as Record<string, unknown>;
  if (typeof data.label !== 'string' || !data.label.trim()) {
    const kind = typeof node.type === 'string' && node.type.trim() ? node.type.trim() : 'node';
    data.label = `${kind} (${node.id})`;
  }
  return { ...node, data };
}

const idStr = z.string().trim().min(1).max(128);
const workspaceIdStr = z.string().trim().regex(/^[\w-]+$/);
const revisionStr = z.string().regex(/^[0-9]{1,19}$/);

const createCanvasSchema = z.strictObject({
  requestId: idStr,
  workspaceId: workspaceIdStr,
  memberId: idStr.optional(),
  name: z.string().trim().min(1).max(120),
  initialPrompt: z.string().max(16_000).optional(),
  aspectRatio: z.string().trim().max(16).optional(),
});

const renameProjectSchema = z.strictObject({
  workspaceId: workspaceIdStr,
  title: z.string().trim().min(1).max(120).optional(),
  requestId: idStr.optional(),
});

const canvasNodeSchema = z.looseObject({
  id: idStr,
  type: z.string().optional(),
  position: z.object({ x: z.number(), y: z.number() }).optional(),
  data: z.record(z.string(), z.unknown()).default({}),
});

const canvasEdgeSchema = z.looseObject({
  id: z.string().optional(),
  source: idStr,
  target: idStr,
  sourceHandle: z.string().optional(),
  targetHandle: z.string().optional(),
  label: z.string().optional(),
});

const canvasGraphSchema = z.looseObject({
  nodes: z.array(canvasNodeSchema).default([]),
  edges: z.array(canvasEdgeSchema).default([]),
  aspectRatio: z.string().optional(),
  targetDurationSec: z.number().optional(),
  maxDurationSec: z.number().optional(),
  consistencyLock: z.record(z.string(), z.unknown()).optional(),
});

const authorOpSchema = z.strictObject({
  op: z.enum(['replace_graph', 'add_node', 'update_node', 'delete_node', 'connect_nodes', 'disconnect_nodes']),
  graph: canvasGraphSchema.optional(),
  node: canvasNodeSchema.optional(),
  nodeId: idStr.optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  edge: canvasEdgeSchema.optional(),
  edgeId: idStr.optional(),
  source: idStr.optional(),
  target: idStr.optional(),
});

const authorRequestSchema = z.strictObject({
  requestId: idStr,
  workspaceId: workspaceIdStr,
  memberId: idStr.optional(),
  projectId: idStr,
  canvasId: idStr.optional(),
  expectedRevision: revisionStr,
  graph: canvasGraphSchema.optional(),
  operations: z.array(authorOpSchema).min(1).max(200).optional(),
});

const quotePreviewSchema = z.strictObject({
  workspaceId: workspaceIdStr,
  memberId: idStr,
  projectId: idStr,
  canvasId: idStr,
  expectedRevision: revisionStr,
  batchId: idStr,
  stage: z.enum(['casting', 'keyframes', 'production', 'stitch', 'retake']).optional(),
  nodeId: idStr.optional(),
  nodeIds: z.array(idStr).max(100).optional(),
});

const produceRequestSchema = z.strictObject({
  requestId: idStr,
  workspaceId: workspaceIdStr,
  memberId: idStr,
  role: z.string().max(64).optional(),
  projectId: idStr,
  canvasId: idStr,
  expectedRevision: revisionStr,
  batchId: idStr,
  quoteId: z.string().trim().min(1).max(256),
  stage: z.enum(['casting', 'keyframes', 'production', 'stitch', 'retake']).optional(),
  nodeId: idStr.optional(),
  targetNodeId: idStr.optional(),
  retakeCost: z.string().regex(/^\d+$/).optional(),
});

const FORBIDDEN_OUTPUT_KEYS = new Set([
  'outputAssets',
  'outputAsset',
  'outputAssetId',
  'outputUrl',
  'outputMedia',
  'outputs',
  'outputText',
  'takeHistory',
  'activeTakeIndex',
  'activeTakeId',
  'lastJobId',
  'lastCostUsd',
  'generatedUrl',
  'generatedMediaUrl',
  'generatedAssets',
  'generatedAssetId',
  'generatedAt',
  'generationRunId',
  'resultUrl',
  'resultMedia',
  'resultAssets',
  'renderedUrl',
  'renderUrl',
  'artifactUrl',
  'mediaUrl',
  'videoUrl',
  'imageUrl',
  'audioUrl',
  'finalVideoUrl',
  'previewOutputUrl',
  'stitchedVideoUrl',
]);

const FORBIDDEN_STATUS_VALUES = new Set(['completed', 'succeeded', 'done', 'generated']);
const ALLOWED_USER_REFERENCE_SUBTREE_KEYS = new Set(['referenceAssets', 'uploadedAssets', 'consistencyLock']);
const MAX_OUTPUT_SCAN_DEPTH = 8;

const BLOCKED_SOCIAL_HOST_SUFFIXES = [
  'douyin.com',
  'iesdouyin.com',
  'douyinvod.com',
  'xiaohongshu.com',
  'xhslink.com',
  'xhscdn.com',
  'bilibili.com',
  'b23.tv',
  'bilivideo.com',
  'youtube.com',
  'youtu.be',
  'youtube-nocookie.com',
  'tiktok.com',
  'tiktokv.com',
];

function isSocialBlockedUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    return BLOCKED_SOCIAL_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`));
  } catch {
    return false;
  }
}

function scanValueForForbiddenOutputWrites(value: unknown, depth: number): string | null {
  if (depth > MAX_OUTPUT_SCAN_DEPTH || value === null || value === undefined || typeof value !== 'object') {
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const bad = scanValueForForbiddenOutputWrites(item, depth + 1);
      if (bad) return bad;
    }
    return null;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === undefined) continue;
    if (FORBIDDEN_OUTPUT_KEYS.has(key)) return key;
    if (
      depth === 0
      && key === 'status'
      && typeof entry === 'string'
      && FORBIDDEN_STATUS_VALUES.has(entry.trim().toLowerCase())
    ) {
      return `status=${entry}`;
    }
    if (entry && typeof entry === 'object' && !ALLOWED_USER_REFERENCE_SUBTREE_KEYS.has(key)) {
      const nested = scanValueForForbiddenOutputWrites(entry, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

function hasForbiddenOutputWrites(data: Record<string, unknown> | undefined): string | null {
  if (!data) return null;
  return scanValueForForbiddenOutputWrites(data, 0);
}

function canonicalReplacer(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function canonicalGraphJson(graph: TvCanvasGraphDocument): string {
  return JSON.stringify(graph ?? { nodes: [], edges: [] }, canonicalReplacer);
}

function computeInternalFingerprint(input: {
  projectId: string;
  canvasId: string;
  expectedRevision: string;
  batchId: string;
  nodeId?: string;
  graph: TvCanvasGraphDocument;
  graphText?: string | null;
}): string {
  const serialized = typeof input.graphText === 'string'
    ? input.graphText
    : canonicalGraphJson(input.graph);
  return fingerprint(
    input.projectId,
    {
      canvasId: input.canvasId,
      expectedRevision: input.expectedRevision,
      batchId: input.batchId,
      ...(input.nodeId ? { nodeId: input.nodeId } : {}),
    },
    serialized,
  );
}

function embedPathFor(projectId: string, canvasId: string): string {
  return `${OPENTV_APP_PREFIX}/projects/${encodeURIComponent(projectId)}/canvas/${encodeURIComponent(canvasId)}?cloud=1&embed=studio`;
}

function verifyInternalToken(actual: string | undefined, expected: string): boolean {
  if (!actual || !expected) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface InternalSuperAgentRoutesOptions {
  /** Secret used to sign quote preview IDs (defaults to serviceToken when omitted). */
  readonly quoteSecret?: string;
  /** Optional Redis/BullMQ transport for real-time SSE & media job dispatch. */
  readonly bus?: Transport;
  /** Optional node cost estimator returning exact positive integer credits per priced node. */
  readonly estimateNodeCredits?: (
    node: { id: string; type?: string; data: Record<string, unknown> },
    actor: { workspaceId: string; memberId: string; role: string },
  ) => Promise<bigint>;
}

export async function defaultEstimateNodeCredits(node: { type?: string; data: Record<string, unknown> }): Promise<bigint> {
  const explicit = node.data?.estimatedCredits;
  if (typeof explicit === 'number' && Number.isSafeInteger(explicit) && explicit > 0) return BigInt(explicit);
  const type = String(node.type ?? node.data?.nodeType ?? '').toLowerCase();
  if (type === 'video') {
    const dur = typeof node.data?.durationSec === 'number' && node.data.durationSec > 0 ? Math.ceil(node.data.durationSec) : 5;
    return BigInt(dur * 20);
  }
  if (type === 'image') return 15n;
  if (type === 'audio') return 10n;
  return 0n;
}

/**
 * Contract ② (`opengame-api` SuperAgent -> `opentv-api`):
 * Coarse-grained atomic internal HTTP endpoints protected by `OPENTV_SUPERAGENT_SERVICE_TOKEN`.
 * Backed directly by OpenTV PostgreSQL tables (`tv_projects`, `tv_canvases`,
 * `tv_quote_confirmations`, `tv_dag_runs`, `tv_jobs`, `tv_interactive_stories`).
 */
export function internalSuperAgentRoutes(
  db: Pool,
  serviceToken: string,
  options: InternalSuperAgentRoutesOptions = {},
) {
  const app = new Hono();
  const quoteSecret = options.quoteSecret || serviceToken;
  const estimateCredits = options.estimateNodeCredits ?? defaultEstimateNodeCredits;
  let sharedBus: Transport | undefined = options.bus;
  const getBus = (): Transport | null => {
    if (sharedBus) return sharedBus;
    if (!process.env.REDIS_URL) return null;
    try {
      sharedBus = transport(process.env);
      const opened = sharedBus;
      process.once('SIGTERM', () => {
        void opened.close();
      });
      return sharedBus;
    } catch {
      // fail-open: Redis transport unavailable; authoring still succeeds in Postgres
      return null;
    }
  };

  app.use('*', async (c, next) => {
    if (!verifyInternalToken(c.req.header(INTERNAL_SERVICE_TOKEN_HEADER), serviceToken)) {
      return c.json({ error: 'unauthorized' }, 401);
    }
    await next();
  });

  app.get('/health', c => c.json({ ok: true, service: 'opentv-api' }));

  // 1. List TV projects + primary canvas metadata
  app.get('/projects', async c => {
    const workspaceId = c.req.query('workspaceId') || c.req.header('x-od-workspace-id') || '';
    if (!workspaceIdStr.safeParse(workspaceId).success) return c.json({ error: 'invalid_workspace' }, 400);
    const rawLimit = Number(c.req.query('limit') ?? '50');
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 50;
    const { rows } = await db.query<{
      project_id: string;
      title: string;
      created_at: Date;
      canvas_id: string | null;
      graph: TvCanvasGraphDocument | null;
      revision: string | null;
    }>(
      `SELECT p.project_id, p.title, p.created_at, c.canvas_id, c.graph, c.revision::text
       FROM tv_projects p
       LEFT JOIN LATERAL (
         SELECT canvas_id, graph, revision FROM tv_canvases
         WHERE workspace_id = p.workspace_id AND project_id = p.project_id
         ORDER BY canvas_id LIMIT 1
       ) c ON true
       WHERE p.workspace_id = $1 AND p.project_id <> 'adapt-studio'
       ORDER BY p.created_at DESC, p.project_id
       LIMIT $2`,
      [workspaceId, limit],
    );
    const projects: TvInternalProjectListItem[] = rows.map(row => {
      const canvasId = row.canvas_id ?? 'default';
      const nodes = Array.isArray(row.graph?.nodes) ? row.graph.nodes : [];
      const edges = Array.isArray(row.graph?.edges) ? row.graph.edges : [];
      return {
        projectId: row.project_id,
        canvasId,
        name: row.title,
        revision: row.revision ?? '1',
        ...(typeof row.graph?.aspectRatio === 'string' ? { aspectRatio: row.graph.aspectRatio } : {}),
        nodeCount: nodes.length,
        edgeCount: edges.length,
        updatedAt: row.created_at instanceof Date ? row.created_at.toISOString() : undefined,
        embedPath: embedPathFor(row.project_id, canvasId),
      };
    });
    return c.json({ projects, nextCursor: null });
  });

  // 2. Create project + initial canvas
  app.post('/canvases', async c => {
    const parsed = createCanvasSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(invalidInputBody(parsed.error), 400);
    const { requestId, workspaceId, memberId, name, aspectRatio, initialPrompt } = parsed.data;
    const trimmedPrompt = initialPrompt?.trim();

    const result = await transaction(db, async client => {
      // Serialize concurrent retries for the same (workspaceId, requestId).
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [workspaceId, requestId]);
      const existing = await client.query<{ project_id: string; canvas_id: string; title: string }>(
        `SELECT project_id, canvas_id, title FROM tv_internal_canvas_requests
         WHERE workspace_id = $1 AND request_id = $2`,
        [workspaceId, requestId],
      );
      if (existing.rows.length > 0) {
        const row = existing.rows[0];
        const revRow = await client.query<{ revision: string }>(
          `SELECT revision::text FROM tv_canvases WHERE workspace_id = $1 AND project_id = $2 AND canvas_id = $3`,
          [workspaceId, row.project_id, row.canvas_id],
        );
        return {
          replayed: true,
          projectId: row.project_id,
          canvasId: row.canvas_id,
          title: row.title,
          revision: String(revRow.rows[0]?.revision ?? '1'),
        };
      }

      const createdProject = await createProject(client, workspaceId, memberId ?? 'super-agent', name);
      const { canvas: createdCanvas } = await createCanvas(client, workspaceId, createdProject.id);

      if (aspectRatio) {
        const updated = await client.query<{ revision: string }>(
          `UPDATE tv_canvases
           SET graph = COALESCE(graph, '{}'::jsonb) || jsonb_build_object('aspectRatio', $4::text)
           WHERE workspace_id = $1 AND project_id = $2 AND canvas_id = $3
           RETURNING revision::text`,
          [workspaceId, createdProject.id, createdCanvas.id, aspectRatio],
        );
        if (updated.rows[0]?.revision) {
          createdCanvas.revision = updated.rows[0].revision;
        }
      }

      if (trimmedPrompt) {
        const nodeId = 'node-initial-prompt';
        const graph = {
          name: 'Canvas 1',
          ...(aspectRatio ? { aspectRatio } : {}),
          nodes: [
            {
              id: nodeId,
              type: 'text',
              position: { x: 160, y: 160 },
              data: { label: '初始提示词', prompt: trimmedPrompt },
            },
          ],
          edges: [],
        };
        const nodePositions = { [nodeId]: { x: 160, y: 160 } };
        const updatedPrompt = await client.query<{ revision: string }>(
          `UPDATE tv_canvases
           SET graph = $4::jsonb, node_positions = $5::jsonb
           WHERE workspace_id = $1 AND project_id = $2 AND canvas_id = $3
           RETURNING revision::text`,
          [workspaceId, createdProject.id, createdCanvas.id, JSON.stringify(graph), JSON.stringify(nodePositions)],
        );
        if (updatedPrompt.rows[0]?.revision) {
          createdCanvas.revision = updatedPrompt.rows[0].revision;
        }
      }

      await client.query(
        `INSERT INTO tv_internal_canvas_requests (workspace_id, request_id, project_id, canvas_id, title)
         VALUES ($1, $2, $3, $4, $5)`,
        [workspaceId, requestId, createdProject.id, createdCanvas.id, createdProject.title],
      );

      return {
        replayed: false,
        projectId: createdProject.id,
        canvasId: createdCanvas.id,
        title: createdProject.title,
        revision: String(createdCanvas.revision ?? '1'),
      };
    });

    const summary: TvSuperAgentCanvasSummary = {
      projectId: result.projectId,
      canvasId: result.canvasId,
      name: result.title,
      revision: result.revision,
      embedPath: embedPathFor(result.projectId, result.canvasId),
    };
    return c.json(summary, result.replayed ? 200 : 201);
  });

  // 3. Rename project metadata
  app.patch('/projects/:projectId', async c => {
    const projectId = c.req.param('projectId');
    const parsed = renameProjectSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || !parsed.data.title) return c.json({ error: 'invalid_input' }, 400);
    const { rows } = await db.query<{ project_id: string; title: string }>(
      `UPDATE tv_projects SET title = $3 WHERE workspace_id = $1 AND project_id = $2 RETURNING project_id, title`,
      [parsed.data.workspaceId, projectId, parsed.data.title],
    );
    if (!rows.length) return c.json({ error: 'PROJECT_NOT_FOUND' }, 404);
    return c.json({ projectId: rows[0].project_id, name: rows[0].title });
  });

  // 4. Read project canvas (supports optional canvasId; returns graph + active job / quote hints)
  app.get('/projects/:projectId/canvas', async c => {
    const projectId = c.req.param('projectId');
    const workspaceId = c.req.query('workspaceId') || c.req.header('x-od-workspace-id') || '';
    if (!workspaceIdStr.safeParse(workspaceId).success) return c.json({ error: 'invalid_workspace' }, 400);
    const requestedCanvasId = c.req.query('canvasId');

    const proj = await db.query<{ title: string }>(
      `SELECT title FROM tv_projects WHERE workspace_id = $1 AND project_id = $2`,
      [workspaceId, projectId],
    );
    if (!proj.rowCount) return c.json({ error: 'PROJECT_NOT_FOUND' }, 404);

    let canvasId = requestedCanvasId ?? '';
    let graph: TvCanvasGraphDocument | undefined;
    let rawGraphText: string | undefined;
    let revision = '1';

    if (canvasId) {
      const { rows } = await db.query<{
        canvas_id?: string;
        graph: TvCanvasGraphDocument;
        graph_text?: string;
        revision: string;
      }>(
        `SELECT canvas_id, graph, graph::text AS graph_text, revision::text FROM tv_canvases
         WHERE workspace_id = $1 AND project_id = $2 AND canvas_id = $3`,
        [workspaceId, projectId, canvasId],
      );
      if (!rows.length) return c.json({ error: 'CANVAS_NOT_FOUND' }, 404);
      graph = (rows[0].graph ?? { nodes: [], edges: [] }) as TvCanvasGraphDocument;
      rawGraphText = typeof rows[0].graph_text === 'string' ? rows[0].graph_text : undefined;
      revision = String(rows[0].revision);
    } else {
      const { rows } = await db.query<{
        canvas_id: string;
        graph: TvCanvasGraphDocument;
        graph_text?: string;
        revision: string;
      }>(
        `SELECT canvas_id, graph, graph::text AS graph_text, revision::text FROM tv_canvases
         WHERE workspace_id = $1 AND project_id = $2 ORDER BY canvas_id LIMIT 1`,
        [workspaceId, projectId],
      );
      if (!rows.length) return c.json({ error: 'CANVAS_NOT_FOUND' }, 404);
      canvasId = rows[0].canvas_id;
      graph = rows[0].graph ?? { nodes: [], edges: [] };
      rawGraphText = typeof rows[0].graph_text === 'string' ? rows[0].graph_text : undefined;
      revision = rows[0].revision;
    }

    const [activeJobsRes, quoteRes] = await Promise.all([
      db.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM tv_jobs j JOIN tv_dag_runs r USING (workspace_id, run_id)
         WHERE r.workspace_id = $1 AND r.project_id = $2 AND r.canvas_id = $3
           AND j.status IN ('queued', 'running', 'submitting', 'cancelling')`,
        [workspaceId, projectId, canvasId],
      ),
      db.query<{ quote_id: string }>(
        `SELECT quote_id FROM tv_quote_confirmations
         WHERE workspace_id = $1 AND project_id = $2 AND revoked_at IS NULL AND expires_at > clock_timestamp()
         ORDER BY confirmed_at DESC LIMIT 1`,
        [workspaceId, projectId],
      ),
    ]);

    const record: TvInternalCanvasRecord = {
      projectId,
      canvasId,
      name: proj.rows[0].title,
      revision,
      ...(typeof graph.aspectRatio === 'string' ? { aspectRatio: graph.aspectRatio } : {}),
      graph: {
        nodes: Array.isArray(graph.nodes) ? graph.nodes : [],
        edges: Array.isArray(graph.edges) ? graph.edges : [],
        ...(graph.aspectRatio ? { aspectRatio: graph.aspectRatio } : {}),
        ...(graph.targetDurationSec !== undefined ? { targetDurationSec: graph.targetDurationSec } : {}),
        ...(graph.maxDurationSec !== undefined ? { maxDurationSec: graph.maxDurationSec } : {}),
        ...(graph.consistencyLock ? { consistencyLock: graph.consistencyLock } : {}),
      },
      ...(rawGraphText !== undefined ? { rawGraphText } : {}),
      ...(quoteRes.rows[0]?.quote_id ? { pendingQuoteId: quoteRes.rows[0].quote_id } : {}),
      activeJobs: Number(activeJobsRes.rows[0]?.cnt ?? '0'),
      embedPath: embedPathFor(projectId, canvasId),
    };
    return c.json(record);
  });

  // 5. Batch DAG graph authoring with CAS revision lock and AI output-slot write protection
  app.post('/projects/:projectId/canvas/author', async c => {
    const parsed = authorRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(invalidInputBody(parsed.error), 400);
    const input = parsed.data;

    // Defense-in-depth: forbid AI media output slot writes at the OpenTV service layer too.
    if (input.graph) {
      for (const node of input.graph.nodes) {
        const badKey = hasForbiddenOutputWrites(node.data);
        if (badKey) return c.json({ error: 'TV_OUTPUT_SLOT_WRITE_FORBIDDEN', field: badKey }, 400);
      }
    }
    for (const op of input.operations ?? []) {
      const badKey = hasForbiddenOutputWrites(op.node?.data) ?? hasForbiddenOutputWrites(op.data);
      if (badKey) return c.json({ error: 'TV_OUTPUT_SLOT_WRITE_FORBIDDEN', field: badKey }, 400);
      if (op.graph) {
        for (const node of op.graph.nodes) {
          const nestedBad = hasForbiddenOutputWrites(node.data);
          if (nestedBad) return c.json({ error: 'TV_OUTPUT_SLOT_WRITE_FORBIDDEN', field: nestedBad }, 400);
        }
      }
    }

    const authored = await transaction(db, async client => {
      const { rows } = await client.query<{
        canvas_id: string;
        graph: TvCanvasGraphDocument;
        node_positions?: Record<string, { x: number; y: number }>;
        revision: string;
      }>(
        `SELECT canvas_id, graph, node_positions, revision::text FROM tv_canvases
         WHERE workspace_id = $1 AND project_id = $2 AND ($3::text IS NULL OR canvas_id = $3)
         ORDER BY canvas_id LIMIT 1 FOR UPDATE`,
        [input.workspaceId, input.projectId, input.canvasId ?? null],
      );
      if (!rows.length) return { status: 404 as const, body: { error: 'CANVAS_NOT_FOUND' } };
      const current = rows[0];
      if (current.revision !== input.expectedRevision) {
        return {
          status: 409 as const,
          body: { error: 'REVISION_CONFLICT', currentRevision: current.revision },
        };
      }

      const nextPositions: Record<string, { x: number; y: number }> =
        current.node_positions && typeof current.node_positions === 'object'
          ? { ...current.node_positions }
          : {};

      let nextGraph: TvCanvasGraphDocument = input.graph
        ? {
            ...input.graph,
            nodes: input.graph.nodes.map(n => ensureNodeLabel(n)),
            edges: [...input.graph.edges],
          }
        : {
            ...(current.graph ?? {}),
            nodes: Array.isArray(current.graph?.nodes) ? [...current.graph.nodes] : [],
            edges: Array.isArray(current.graph?.edges) ? [...current.graph.edges] : [],
          };

      if (input.graph) {
        for (const k of Object.keys(nextPositions)) delete nextPositions[k];
        for (const n of nextGraph.nodes) {
          if (n.position) nextPositions[n.id] = { x: n.position.x, y: n.position.y };
        }
      }

      for (const op of input.operations ?? []) {
        switch (op.op) {
          case 'replace_graph':
            if (!op.graph) return { status: 400 as const, body: { error: 'INVALID_GRAPH' } };
            nextGraph = {
              ...op.graph,
              nodes: op.graph.nodes.map(n => ensureNodeLabel(n)),
              edges: [...op.graph.edges],
            };
            for (const k of Object.keys(nextPositions)) delete nextPositions[k];
            for (const n of nextGraph.nodes) {
              if (n.position) nextPositions[n.id] = { x: n.position.x, y: n.position.y };
            }
            break;
          case 'add_node': {
            if (!op.node) return { status: 400 as const, body: { error: 'INVALID_NODE' } };
            if (nextGraph.nodes.some(n => n.id === op.node!.id)) {
              return { status: 409 as const, body: { error: 'DUPLICATE_NODE', nodeId: op.node.id } };
            }
            const normalized = ensureNodeLabel(op.node);
            nextGraph.nodes.push(normalized);
            if (normalized.position) {
              nextPositions[normalized.id] = { x: normalized.position.x, y: normalized.position.y };
            }
            break;
          }
          case 'update_node': {
            if (!op.nodeId || !op.data) return { status: 400 as const, body: { error: 'INVALID_UPDATE' } };
            const target = nextGraph.nodes.find(n => n.id === op.nodeId);
            if (!target) return { status: 404 as const, body: { error: 'NODE_NOT_FOUND', nodeId: op.nodeId } };
            target.data = { ...target.data, ...op.data };
            if (typeof target.data.label !== 'string' || !target.data.label.trim()) {
              target.data.label = `${target.type || 'node'} (${target.id})`;
            }
            if (op.node?.position) {
              target.position = op.node.position;
              nextPositions[target.id] = { x: op.node.position.x, y: op.node.position.y };
            }
            break;
          }
          case 'delete_node': {
            if (!op.nodeId) return { status: 400 as const, body: { error: 'INVALID_DELETE' } };
            if (!nextGraph.nodes.some(n => n.id === op.nodeId)) {
              return { status: 404 as const, body: { error: 'NODE_NOT_FOUND', nodeId: op.nodeId } };
            }
            nextGraph.nodes = nextGraph.nodes.filter(n => n.id !== op.nodeId);
            nextGraph.edges = nextGraph.edges.filter(e => e.source !== op.nodeId && e.target !== op.nodeId);
            delete nextPositions[op.nodeId];
            break;
          }
          case 'connect_nodes': {
            if (!op.edge) return { status: 400 as const, body: { error: 'INVALID_EDGE' } };
            if (!nextGraph.nodes.some(n => n.id === op.edge!.source) || !nextGraph.nodes.some(n => n.id === op.edge!.target)) {
              return { status: 404 as const, body: { error: 'NODE_NOT_FOUND' } };
            }
            nextGraph.edges.push(op.edge);
            break;
          }
          case 'disconnect_nodes': {
            nextGraph.edges = nextGraph.edges.filter(e => {
              if (op.edgeId && e.id === op.edgeId) return false;
              if (op.source && op.target && e.source === op.source && e.target === op.target) return false;
              return true;
            });
            break;
          }
        }
      }

      const ids = new Set(nextGraph.nodes.map(n => n.id));
      if (ids.size !== nextGraph.nodes.length || nextGraph.edges.some(e => !ids.has(e.source) || !ids.has(e.target))) {
        return { status: 400 as const, body: { error: 'INVALID_GRAPH' } };
      }

      const updated = await client.query<{ revision: string }>(
        `UPDATE tv_canvases SET graph = $5::jsonb, node_positions = $6::jsonb
         WHERE workspace_id = $1 AND project_id = $2 AND canvas_id = $3 AND revision = $4::bigint
         RETURNING revision::text`,
        [
          input.workspaceId,
          input.projectId,
          current.canvas_id,
          input.expectedRevision,
          JSON.stringify(nextGraph),
          JSON.stringify(nextPositions),
        ],
      );
      if (!updated.rowCount) {
        return { status: 409 as const, body: { error: 'REVISION_CONFLICT' } };
      }

      const response: TvInternalAuthorResponse = {
        requestId: input.requestId,
        projectId: input.projectId,
        canvasId: current.canvas_id,
        revision: updated.rows[0].revision,
        nodeCount: nextGraph.nodes.length,
        edgeCount: nextGraph.edges.length,
        embedPath: embedPathFor(input.projectId, current.canvas_id),
        graph: nextGraph,
      };
      return { status: 200 as const, body: response };
    });

    if (authored.status === 200) {
      const bus = getBus();
      if (bus) {
        await bus.client
          .publish(
            channel(input.workspaceId) + 'proj:' + input.projectId,
            JSON.stringify({
              type: 'canvas:updated',
              projectId: input.projectId,
              canvasId: authored.body.canvasId,
              payload: { revision: authored.body.revision },
              timestamp: new Date().toISOString(),
            }),
          )
          .catch(() => {
            // fail-open: SSE notification failure must not roll back an already-committed canvas write
          });
      }
    }

    return c.json(authored.body, authored.status);
  });

  // 6. Read-only staged quote preview (NEVER creates tv_quote_confirmations or queues jobs)
  app.post('/projects/:projectId/quotes/preview', async c => {
    const parsed = quotePreviewSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'invalid_input' }, 400);
    const input = parsed.data;
    const role = c.req.header('x-od-member-role') || 'editor';

    const { rows: canvasRows } = await db.query<{
      graph: TvCanvasGraphDocument;
      graph_text?: string;
      revision: string;
    }>(
      `SELECT graph, graph::text AS graph_text, revision::text FROM tv_canvases
       WHERE workspace_id = $1 AND project_id = $2 AND canvas_id = $3`,
      [input.workspaceId, input.projectId, input.canvasId],
    );
    const canvas = canvasRows[0];
    if (!canvas) return c.json({ error: 'CANVAS_NOT_FOUND' }, 404);
    if (String(canvas.revision) !== input.expectedRevision) {
      return c.json({ error: 'REVISION_CONFLICT', currentRevision: String(canvas.revision) }, 409);
    }

    const graph = (canvas.graph ?? { nodes: [], edges: [] }) as TvCanvasGraphDocument;
    const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
    const targetSet = input.nodeIds?.length ? new Set(input.nodeIds) : undefined;
    const selected = nodes.filter(n => {
      if (input.nodeId) return n.id === input.nodeId;
      if (targetSet) return targetSet.has(n.id);
      return Boolean(n.data?.model) || ['image', 'video', 'audio'].includes(String(n.type ?? n.data?.nodeType ?? '').toLowerCase());
    });
    if (!selected.length || selected.length > 100) {
      return c.json({ error: 'INVALID_BATCH' }, 400);
    }

    let baseline = 0n;
    const pricedNodeIds: string[] = [];
    const perNodeCosts: Array<[string, string]> = [];
    for (const node of selected) {
      const cost = await estimateCredits(node, {
        workspaceId: input.workspaceId,
        memberId: input.memberId,
        role,
      });
      if (cost > 0n) {
        baseline += cost;
        pricedNodeIds.push(node.id);
        perNodeCosts.push([node.id, String(cost)]);
      }
    }

    const inputFingerprint = computeInternalFingerprint({
      projectId: input.projectId,
      canvasId: input.canvasId,
      expectedRevision: input.expectedRevision,
      batchId: input.batchId,
      nodeId: input.nodeId,
      graph,
      graphText: canvas.graph_text,
    });
    const signature = createHmac('sha256', quoteSecret)
      .update(JSON.stringify(['quote-v1', input.workspaceId, input.memberId, inputFingerprint, perNodeCosts]))
      .digest('hex');

    const card: TvInternalQuoteCard = {
      quoteId: inputFingerprint + signature,
      inputFingerprint,
      baselineCost: String(baseline),
      retakeCap: String(baseline / 5n),
      reservedCost: '0',
      confirmed: false,
      canvasId: input.canvasId,
      expectedRevision: input.expectedRevision,
      batchId: input.batchId,
      ...(input.nodeId ? { nodeId: input.nodeId } : {}),
      pricedNodeIds,
    };
    return c.json(card);
  });

  // 7. Read-only quote confirmation status lookup against `tv_quote_confirmations`
  app.get('/projects/:projectId/quotes/:quoteId', async c => {
    const projectId = c.req.param('projectId');
    const quoteId = c.req.param('quoteId');
    const workspaceId = c.req.query('workspaceId') || c.req.header('x-od-workspace-id') || '';
    const memberId = c.req.query('memberId') || c.req.header('x-od-member-id') || null;
    if (!workspaceIdStr.safeParse(workspaceId).success) return c.json({ error: 'invalid_workspace' }, 400);

    const normalizedQuoteId = /^[0-9a-f]{128}$/.test(quoteId) ? quoteId.slice(0, 64) : quoteId;
    const { rows } = await db.query<{
      quote_id: string;
      batch_id: string;
      input_fingerprint: string;
      baseline_cost: string;
      reserved_cost: string;
      revoked_at: Date | null;
      expires_at: Date;
      canvas_id: string | null;
      revision: string | null;
    }>(
      `SELECT q.quote_id, q.batch_id, q.input_fingerprint, q.baseline_cost::text, q.reserved_cost::text,
              q.revoked_at, q.expires_at, r.canvas_id, r.revision::text
       FROM tv_quote_confirmations q
       LEFT JOIN tv_dag_runs r
         ON r.workspace_id = q.workspace_id AND r.project_id = q.project_id AND r.run_id = q.execution_id
       WHERE q.workspace_id = $1 AND q.project_id = $2 AND (q.quote_id = $3 OR q.quote_id = $5)
         AND ($4::text IS NULL OR q.member_id = $4)`,
      [workspaceId, projectId, quoteId, memberId, normalizedQuoteId],
    );
    if (!rows.length) return c.json({ error: 'QUOTE_NOT_FOUND' }, 404);
    const row = rows[0];
    const baseline = BigInt(row.baseline_cost);
    const card: TvInternalQuoteCard = {
      quoteId: row.quote_id,
      inputFingerprint: row.input_fingerprint,
      baselineCost: row.baseline_cost,
      retakeCap: String(baseline / 5n),
      reservedCost: row.reserved_cost,
      confirmed: true,
      revoked: row.revoked_at !== null,
      expired: row.expires_at.getTime() <= Date.now(),
      canvasId: row.canvas_id ?? '',
      expectedRevision: row.revision ?? '',
      batchId: row.batch_id,
      expiresAt: row.expires_at.toISOString(),
    };
    return c.json(card);
  });

  // 8. Paid stage production execution — strictly requires human-confirmed `tv_quote_confirmations` + <=20% retake cap
  app.post('/projects/:projectId/produce', async c => {
    const parsed = produceRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(invalidInputBody(parsed.error), 400);
    const input = parsed.data;

    type DispatchPlan = {
      runId: string;
      sessionHash: string;
      steps: Array<{ nodeId: string; parents: string[]; body: string }>;
      enqueueJobs: Array<{ id: string; nodeId: string }>;
    };
    const dispatchRef: { current: DispatchPlan | null } = { current: null };

    const outcome = await transaction(db, async client => {
      const { rows: [canvas] } = await client.query<{
        graph: TvCanvasGraphDocument;
        graph_text?: string;
        revision: string;
      }>(
        `SELECT graph, graph::text AS graph_text, revision::text FROM tv_canvases
         WHERE workspace_id = $1 AND project_id = $2 AND canvas_id = $3 FOR SHARE`,
        [input.workspaceId, input.projectId, input.canvasId],
      );
      if (!canvas) return { status: 404 as const, body: { error: 'CANVAS_NOT_FOUND' } };
      if (canvas.revision !== input.expectedRevision) {
        return { status: 409 as const, body: { error: 'REVISION_CONFLICT', currentRevision: canvas.revision } };
      }

      const expectedFingerprint = computeInternalFingerprint({
        projectId: input.projectId,
        canvasId: input.canvasId,
        expectedRevision: input.expectedRevision,
        batchId: input.batchId,
        nodeId: input.nodeId,
        graph: canvas.graph ?? { nodes: [], edges: [] },
        graphText: canvas.graph_text,
      });

      const normalizedQuoteId = /^[0-9a-f]{128}$/.test(input.quoteId) ? input.quoteId.slice(0, 64) : input.quoteId;
      const quoteRes = await client.query<{
        quote_id: string;
        input_fingerprint: string;
        baseline_cost: string;
        reserved_cost: string;
        execution_id: string;
      }>(
        `SELECT quote_id, input_fingerprint, baseline_cost::text, reserved_cost::text, execution_id
         FROM tv_quote_confirmations
         WHERE workspace_id = $1 AND project_id = $2 AND (quote_id = $3 OR quote_id = $5) AND member_id = $4
           AND revoked_at IS NULL AND expires_at > clock_timestamp()
         FOR UPDATE`,
        [input.workspaceId, input.projectId, input.quoteId, input.memberId, normalizedQuoteId],
      );
      if (!quoteRes.rowCount) {
        return { status: 409 as const, body: { error: 'QUOTE_CONFIRMATION_REQUIRED' } };
      }
      const quoteRow = quoteRes.rows[0];
      const dbQuoteId = quoteRow.quote_id ?? normalizedQuoteId;
      if (quoteRow.input_fingerprint !== expectedFingerprint) {
        return { status: 409 as const, body: { error: 'QUOTE_FINGERPRINT_MISMATCH' } };
      }

      const latestSeqRow = await client.query<{ seq: string }>(
        `SELECT COALESCE(max(o.order_seq), 0)::text AS seq FROM tv_video_orders o
         JOIN tv_jobs j USING (workspace_id, job_id) JOIN tv_dag_runs r USING (workspace_id, run_id)
         WHERE r.workspace_id = $1 AND r.project_id = $2 AND r.canvas_id = $3`,
        [input.workspaceId, input.projectId, input.canvasId],
      );
      let seq = BigInt(latestSeqRow.rows[0]?.seq ?? '0');

      const graphNodes = Array.isArray(canvas.graph?.nodes) ? canvas.graph.nodes : [];
      const graphEdges = Array.isArray(canvas.graph?.edges) ? canvas.graph.edges : [];
      const buildNodeBody = (node: { id: string; type?: string; data?: Record<string, unknown> }) =>
        JSON.stringify({
          model: String(node.data?.model ?? ''),
          prompt: String(node.data?.prompt ?? ''),
          ...(typeof node.data?.aspectRatio === 'string' ? { aspectRatio: node.data.aspectRatio } : {}),
          ...(typeof node.data?.resolution === 'string' ? { resolution: node.data.resolution } : {}),
          ...(typeof node.data?.durationSec === 'number' ? { durationSec: node.data.durationSec } : {}),
        });

      const isRetake = input.stage === 'retake' && Boolean(input.targetNodeId);
      if (isRetake) {
        const retakeCost = BigInt(input.retakeCost ?? '0');
        const runId = createHash('sha256')
          .update(JSON.stringify(['retake', input.quoteId, input.requestId]))
          .digest('hex');
        const created = await client.query(
          `INSERT INTO tv_dag_runs (workspace_id, project_id, canvas_id, run_id, revision)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
          [input.workspaceId, input.projectId, input.canvasId, runId, input.expectedRevision],
        );
        const jobIds: string[] = [];
        if (created.rowCount) {
          const reserved = await client.query(
            `UPDATE tv_quote_confirmations SET reserved_cost = reserved_cost + $5
             WHERE workspace_id = $1 AND project_id = $2 AND quote_id = $3 AND member_id = $4
               AND revoked_at IS NULL AND expires_at > clock_timestamp()
               AND $5::bigint > 0 AND $5 <= baseline_cost / 5 - reserved_cost`,
            [input.workspaceId, input.projectId, dbQuoteId, input.memberId, String(retakeCost)],
          );
          if (!reserved.rowCount) {
            throw Object.assign(new Error('RETAKE_BUDGET_EXCEEDED'), { statusCode: 409 });
          }
          const jobId = randomUUID();
          const targetNode = graphNodes.find(n => n.id === input.targetNodeId) ?? { id: input.targetNodeId!, data: {} };
          const stepBody = buildNodeBody(targetNode);
          const orderSeq = String(++seq);
          await client.query(
            `INSERT INTO tv_jobs (workspace_id, job_id, run_id, node_id, amr_workspace_member_id, amr_workspace_role)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [input.workspaceId, jobId, runId, input.targetNodeId, input.memberId, input.role ?? 'editor'],
          );
          await client.query(
            `INSERT INTO tv_video_orders (workspace_id, job_id, project_id, canvas_id, node_id, order_seq, idempotency_key, request_body_sha256, quote_id, execution_id, retry_reason, status, inspect_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'user_confirmed_regenerate', 'queued', now())
             ON CONFLICT DO NOTHING`,
            [
              input.workspaceId,
              jobId,
              input.projectId,
              input.canvasId,
              input.targetNodeId,
              orderSeq,
              orderKey(input.workspaceId, jobId, orderSeq),
              digest(stepBody),
              input.quoteId,
              runId,
            ],
          );
          jobIds.push(jobId);
          dispatchRef.current = {
            runId,
            sessionHash: digest(dbQuoteId),
            steps: [{ nodeId: input.targetNodeId!, parents: [], body: stepBody }],
            enqueueJobs: [{ id: jobId, nodeId: input.targetNodeId! }],
          };
        }
        const response: TvInternalProduceResponse = {
          executedRunId: runId,
          quoteId: input.quoteId,
          projectId: input.projectId,
          canvasId: input.canvasId,
          revision: input.expectedRevision,
          stage: 'retake',
          jobIds,
          retake: true,
        };
        return { status: 202 as const, body: response };
      }

      const existingJobs = await client.query<{
        job_id: string;
        node_id?: string | null;
        has_order?: boolean | null;
      }>(
        `SELECT j.job_id, j.node_id, (o.job_id IS NOT NULL) AS has_order
         FROM tv_jobs j
         LEFT JOIN tv_video_orders o ON o.workspace_id = j.workspace_id AND o.job_id = j.job_id
         WHERE j.workspace_id = $1 AND j.run_id = $2
         ORDER BY j.job_id`,
        [input.workspaceId, quoteRow.execution_id],
      );
      const jobIds = existingJobs.rows.map(r => r.job_id);
      if (jobIds.length === 0) {
        const selectedNodes = graphNodes.filter(n =>
          input.nodeId ? n.id === input.nodeId : typeof n.data?.model === 'string' && n.data.model.trim().length > 0,
        );
        if (selectedNodes.length > 0) {
          await client.query(
            `INSERT INTO tv_dag_runs (workspace_id, project_id, canvas_id, run_id, revision)
             VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
            [input.workspaceId, input.projectId, input.canvasId, quoteRow.execution_id, input.expectedRevision],
          );
          const selectedSet = new Set(selectedNodes.map(n => n.id));
          const steps: Array<{ nodeId: string; parents: string[]; body: string }> = [];
          const enqueueJobs: Array<{ id: string; nodeId: string }> = [];
          for (const node of selectedNodes) {
            const jobId = randomUUID();
            const orderSeq = String(++seq);
            const stepBody = buildNodeBody(node);
            const parents = graphEdges
              .filter(e => e.target === node.id && selectedSet.has(e.source))
              .map(e => e.source);
            await client.query(
              `INSERT INTO tv_jobs (workspace_id, job_id, run_id, node_id, amr_workspace_member_id, amr_workspace_role)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [input.workspaceId, jobId, quoteRow.execution_id, node.id, input.memberId, input.role ?? 'editor'],
            );
            await client.query(
              `INSERT INTO tv_video_orders (workspace_id, job_id, project_id, canvas_id, node_id, order_seq, idempotency_key, request_body_sha256, quote_id, execution_id, status, inspect_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued', now())
               ON CONFLICT DO NOTHING`,
              [
                input.workspaceId,
                jobId,
                input.projectId,
                input.canvasId,
                node.id,
                orderSeq,
                orderKey(input.workspaceId, jobId, orderSeq),
                digest(stepBody),
                input.quoteId,
                quoteRow.execution_id,
              ],
            );
            jobIds.push(jobId);
            steps.push({ nodeId: node.id, parents, body: stepBody });
            if (parents.length === 0) enqueueJobs.push({ id: jobId, nodeId: node.id });
          }
          dispatchRef.current = {
            runId: quoteRow.execution_id,
            sessionHash: digest(dbQuoteId),
            steps,
            enqueueJobs,
          };
        }
      } else {
        // Dispatch jobs pre-staged by pilot quote-confirmations that do not yet have video orders / BullMQ dispatch.
        const undispatched = existingJobs.rows.filter(
          (r): r is { job_id: string; node_id: string; has_order: boolean } =>
            typeof r.node_id === 'string' && r.node_id.length > 0 && r.has_order === false,
        );
        if (undispatched.length > 0) {
          const nodeById = new Map(graphNodes.map(n => [n.id, n]));
          const selectedSet = new Set(undispatched.map(r => r.node_id));
          const steps: Array<{ nodeId: string; parents: string[]; body: string }> = [];
          const enqueueJobs: Array<{ id: string; nodeId: string }> = [];
          for (const row of undispatched) {
            const node = nodeById.get(row.node_id) ?? { id: row.node_id, data: {} };
            const orderSeq = String(++seq);
            const stepBody = buildNodeBody(node);
            const parents = graphEdges
              .filter(e => e.target === row.node_id && selectedSet.has(e.source))
              .map(e => e.source);
            await client.query(
              `INSERT INTO tv_video_orders (workspace_id, job_id, project_id, canvas_id, node_id, order_seq, idempotency_key, request_body_sha256, quote_id, execution_id, status, inspect_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'queued', now())
               ON CONFLICT DO NOTHING`,
              [
                input.workspaceId,
                row.job_id,
                input.projectId,
                input.canvasId,
                row.node_id,
                orderSeq,
                orderKey(input.workspaceId, row.job_id, orderSeq),
                digest(stepBody),
                input.quoteId,
                quoteRow.execution_id,
              ],
            );
            steps.push({ nodeId: row.node_id, parents, body: stepBody });
            if (parents.length === 0) enqueueJobs.push({ id: row.job_id, nodeId: row.node_id });
          }
          dispatchRef.current = {
            runId: quoteRow.execution_id,
            sessionHash: digest(dbQuoteId),
            steps,
            enqueueJobs,
          };
        }
      }

      const response: TvInternalProduceResponse = {
        executedRunId: quoteRow.execution_id,
        quoteId: input.quoteId,
        projectId: input.projectId,
        canvasId: input.canvasId,
        revision: input.expectedRevision,
        ...(input.stage ? { stage: input.stage } : {}),
        jobIds,
      };
      return { status: 202 as const, body: response };
    }).catch(error => {
      if ((error as { statusCode?: number }).statusCode === 409) {
        return { status: 409 as const, body: { error: error instanceof Error ? error.message : 'CONFLICT' } };
      }
      throw error;
    });

    const dispatchPlan = dispatchRef.current;
    if (outcome.status === 202 && dispatchPlan) {
      const bus = getBus();
      if (bus) {
        await bus.save(input.workspaceId, dispatchPlan.runId, {
          sessionHash: dispatchPlan.sessionHash,
          steps: dispatchPlan.steps,
        });
        for (const job of dispatchPlan.enqueueJobs) {
          await bus.enqueue(input.workspaceId, job.id);
          await bus.client
            .publish(
              channel(input.workspaceId) + 'proj:' + input.projectId,
              JSON.stringify({
                type: 'job:progress',
                projectId: input.projectId,
                canvasId: input.canvasId,
                nodeId: job.nodeId,
                jobId: job.id,
                payload: {
                  job: {
                    id: job.id,
                    runId: dispatchPlan.runId,
                    projectId: input.projectId,
                    canvasId: input.canvasId,
                    nodeId: job.nodeId,
                    status: 'queued',
                  },
                },
                timestamp: new Date().toISOString(),
              }),
            )
            .catch(() => {
              // fail-open: SSE notification failure must not undo queued BullMQ job
            });
        }
      }
    }

    return c.json(outcome.body, outcome.status);
  });

  // 9. Adapt drama (defense-in-depth 0ms social URL check + session listing/lookup)
  app.post('/adapt', async c => {
    const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') return c.json({ error: 'invalid_input' }, 400);
    const params = (raw.params && typeof raw.params === 'object' ? raw.params : {}) as Record<string, unknown>;
    const urlCandidate = typeof params.videoUrl === 'string' ? params.videoUrl : typeof params.referenceUrl === 'string' ? params.referenceUrl : '';
    if (urlCandidate && isSocialBlockedUrl(urlCandidate)) {
      return c.json({
        code: 'SOCIAL_VIDEO_URL_UNSUPPORTED',
        error: 'Social video links cannot be scraped in cloud; upload a local MP4 file instead.',
        actionRequired: 'upload_local_mp4',
      }, 422);
    }
    return c.json({
      ok: true,
      subAction: typeof raw.subAction === 'string' ? raw.subAction : 'analyze',
      capabilities: { ytDlp: false, directMp4Url: true, s3DirectUpload: true, asyncJobs: true },
    });
  });

  // 10. Sculta 3D zero-GPU spatial blocking
  app.post('/projects/:projectId/sculta', async c => {
    await db.query('SELECT 1');
    const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    return c.json({
      ok: true,
      projectId: c.req.param('projectId'),
      mode: 'worker-media-offline',
      subAction: typeof raw?.subAction === 'string' ? raw.subAction : 'health',
      zeroGpu: true,
    });
  });

  // 11. Interactive story read & author
  function toStoryGraph(row: { story_id: string; project_id: string; draft: Record<string, unknown> }): TvInternalInteractiveStoryGraph {
    return {
      id: row.story_id,
      projectId: row.project_id,
      title: typeof row.draft?.title === 'string' ? row.draft.title : undefined,
      startNodeId: typeof row.draft?.startNodeId === 'string' ? row.draft.startNodeId : '',
      nodes: Array.isArray(row.draft?.nodes) ? (row.draft.nodes as TvInternalInteractiveStoryGraph['nodes']) : [],
    };
  }

  app.get('/projects/:projectId/interactive', async c => {
    const projectId = c.req.param('projectId');
    const workspaceId = c.req.query('workspaceId') || c.req.header('x-od-workspace-id') || '';
    const storyId = c.req.query('storyId') ?? null;
    const isList = c.req.query('list') === '1';
    if (!workspaceIdStr.safeParse(workspaceId).success) return c.json({ error: 'invalid_workspace' }, 400);
    if (isList) {
      const { rows } = await db.query<{ story_id: string; project_id: string; draft: Record<string, unknown> }>(
        `SELECT story_id, project_id, draft FROM tv_interactive_stories
         WHERE workspace_id = $1 AND project_id = $2
         ORDER BY story_id`,
        [workspaceId, projectId],
      );
      return c.json({ stories: rows.map(toStoryGraph) });
    }
    const { rows } = await db.query<{ story_id: string; project_id: string; draft: Record<string, unknown> }>(
      `SELECT story_id, project_id, draft FROM tv_interactive_stories
       WHERE workspace_id = $1 AND project_id = $2 AND ($3::text IS NULL OR story_id = $3)
       ORDER BY story_id LIMIT 1`,
      [workspaceId, projectId, storyId],
    );
    if (!rows.length) return c.json({ error: 'STORY_NOT_FOUND' }, 404);
    return c.json(toStoryGraph(rows[0]));
  });

  app.post('/projects/:projectId/interactive', async c => {
    const projectId = c.req.param('projectId');
    const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') return c.json({ error: 'invalid_input' }, 400);
    const workspaceId = typeof raw.workspaceId === 'string' ? raw.workspaceId : c.req.header('x-od-workspace-id') ?? '';
    if (!workspaceIdStr.safeParse(workspaceId).success) return c.json({ error: 'invalid_workspace' }, 400);
    const subAction = typeof raw.subAction === 'string' ? raw.subAction.trim().toLowerCase() : '';
    const params = (raw.params && typeof raw.params === 'object' ? raw.params : {}) as Record<string, unknown>;

    // Defense-in-depth: read-only subActions never mutate tv_interactive_stories.
    if (subAction === 'list') {
      const { rows } = await db.query<{ story_id: string; project_id: string; draft: Record<string, unknown> }>(
        `SELECT story_id, project_id, draft FROM tv_interactive_stories
         WHERE workspace_id = $1 AND project_id = $2
         ORDER BY story_id`,
        [workspaceId, projectId],
      );
      return c.json({ stories: rows.map(toStoryGraph) });
    }
    if (subAction === 'get') {
      const requestedStoryId = typeof params.storyId === 'string' && params.storyId.trim() ? params.storyId.trim() : null;
      const { rows } = await db.query<{ story_id: string; project_id: string; draft: Record<string, unknown> }>(
        `SELECT story_id, project_id, draft FROM tv_interactive_stories
         WHERE workspace_id = $1 AND project_id = $2 AND ($3::text IS NULL OR story_id = $3)
         ORDER BY story_id LIMIT 1`,
        [workspaceId, projectId, requestedStoryId],
      );
      if (!rows.length) return c.json({ error: 'STORY_NOT_FOUND' }, 404);
      return c.json(toStoryGraph(rows[0]));
    }

    const storyId = typeof params.storyId === 'string' && params.storyId.trim() ? params.storyId.trim() : randomUUID();
    const draft = (params.story && typeof params.story === 'object' ? params.story : {}) as Record<string, unknown>;
    // Matches `0007_interactive.sql` PRIMARY KEY (workspace_id, story_id) with project_id ownership guard.
    const result = await db.query<{ story_id: string }>(
      `INSERT INTO tv_interactive_stories (workspace_id, project_id, story_id, draft)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (workspace_id, story_id) DO UPDATE
         SET draft = EXCLUDED.draft
         WHERE tv_interactive_stories.project_id = EXCLUDED.project_id
       RETURNING story_id`,
      [workspaceId, projectId, storyId, JSON.stringify({ ...draft, id: storyId, projectId })],
    );
    if (!result.rows.length) {
      return c.json({ error: 'STORY_PROJECT_CONFLICT' }, 409);
    }
    return c.json({ projectId, storyId, saved: true });
  });

  // 12. Jobs list, inspect, cancel
  app.get('/jobs', async c => {
    const workspaceId = c.req.query('workspaceId') || c.req.header('x-od-workspace-id') || '';
    if (!workspaceIdStr.safeParse(workspaceId).success) return c.json({ error: 'invalid_workspace' }, 400);
    const projectId = c.req.query('projectId') ?? null;
    const runId = c.req.query('runId') ?? null;
    const rawLimit = Number(c.req.query('limit') ?? '100');
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 100;
    const { rows } = await db.query<{
      job_id: string;
      run_id: string;
      project_id: string;
      canvas_id: string;
      node_id: string;
      status: string;
    }>(
      `SELECT j.job_id, j.run_id, r.project_id, r.canvas_id, j.node_id, j.status
       FROM tv_jobs j JOIN tv_dag_runs r USING (workspace_id, run_id)
       WHERE r.workspace_id = $1 AND ($2::text IS NULL OR r.project_id = $2) AND ($3::text IS NULL OR j.run_id = $3)
       ORDER BY r.created_at DESC, j.job_id LIMIT $4`,
      [workspaceId, projectId, runId, limit],
    );
    const jobs: TvInternalJobRecord[] = rows.map(row => ({
      jobId: row.job_id,
      runId: row.run_id,
      projectId: row.project_id,
      canvasId: row.canvas_id,
      nodeId: row.node_id,
      status: row.status,
    }));
    return c.json({ jobs });
  });

  app.get('/jobs/:jobId', async c => {
    const jobId = c.req.param('jobId');
    const workspaceId = c.req.query('workspaceId') || c.req.header('x-od-workspace-id') || '';
    if (!workspaceIdStr.safeParse(workspaceId).success) return c.json({ error: 'invalid_workspace' }, 400);
    const { rows } = await db.query<{
      job_id: string;
      run_id: string;
      project_id: string;
      canvas_id: string;
      node_id: string;
      status: string;
    }>(
      `SELECT j.job_id, j.run_id, r.project_id, r.canvas_id, j.node_id, j.status
       FROM tv_jobs j JOIN tv_dag_runs r USING (workspace_id, run_id)
       WHERE r.workspace_id = $1 AND j.job_id = $2`,
      [workspaceId, jobId],
    );
    if (!rows.length) return c.json({ error: 'JOB_NOT_FOUND' }, 404);
    const row = rows[0];
    return c.json({
      jobId: row.job_id,
      runId: row.run_id,
      projectId: row.project_id,
      canvasId: row.canvas_id,
      nodeId: row.node_id,
      status: row.status,
    } satisfies TvInternalJobRecord);
  });

  app.post('/jobs/:jobId/cancel', async c => {
    const jobId = c.req.param('jobId');
    const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    const workspaceId = (typeof raw?.workspaceId === 'string' ? raw.workspaceId : c.req.header('x-od-workspace-id')) ?? '';
    if (!workspaceIdStr.safeParse(workspaceId).success) return c.json({ error: 'invalid_workspace' }, 400);
    const { rows } = await db.query<{
      job_id: string;
      run_id: string;
      project_id: string;
      canvas_id: string;
      node_id: string;
      status: string;
    }>(
      `UPDATE tv_jobs j SET status = 'cancelled' FROM tv_dag_runs r
       WHERE j.workspace_id = r.workspace_id AND j.run_id = r.run_id
         AND r.workspace_id = $1 AND j.job_id = $2 AND j.status = 'queued'
       RETURNING j.job_id, j.run_id, r.project_id, r.canvas_id, j.node_id, j.status`,
      [workspaceId, jobId],
    );
    if (!rows.length) return c.json({ error: 'JOB_NOT_QUEUED' }, 409);
    const row = rows[0];
    return c.json({
      jobId: row.job_id,
      runId: row.run_id,
      projectId: row.project_id,
      canvasId: row.canvas_id,
      nodeId: row.node_id,
      status: row.status,
    } satisfies TvInternalJobRecord);
  });

  return app;
}
