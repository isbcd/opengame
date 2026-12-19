import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import {
  INTERNAL_SERVICE_TOKEN_HEADER,
  type TvCanvasGraphDocument,
  type TvInternalInteractiveStoryGraph,
} from '../packages/opentv-contracts/index.ts';
import { dispatchKernelTool } from '../kernel-dispatcher.ts';
import { Phase1Service } from '../phase1.ts';
import { WorkspaceStore } from '../workspace.ts';
import { runTvCanvasAudit, runTvInteractiveAudit } from '../src/mcp/pilot-tv-verifiers.ts';
import { computeTvQuoteFingerprint, type PilotTvPort } from '../src/mcp/pilot-tv-kernel.ts';
import { internalSuperAgentRoutes } from '../services/opentv-api/server/cloud/routes/internal.ts';
import { fingerprint as pilotQuoteFingerprint } from '../services/opentv-api/server/cloud/pilot/quotes.ts';
import { pilot as openTvPilotRouter } from '../services/opentv-api/server/cloud/pilot/index.ts';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

describe('TV Studio Deterministic Read-Only Verifiers', () => {
  it('canvas_audit passes a clean multi-shot canvas graph with zero errors', () => {
    const cleanGraph: TvCanvasGraphDocument = {
      aspectRatio: '9:16',
      maxDurationSec: 20,
      consistencyLock: { characterSheetNodeId: 'img-cast' },
      nodes: [
        { id: 'script-1', type: 'script', data: { label: 'Beat 1', prompt: 'Hero steps into neon rain' } },
        { id: 'img-cast', type: 'image', data: { label: 'Character Sheet', prompt: 'Turnaround', aspectRatio: '9:16', model: 'nano-banana-3' } },
        { id: 'img-kf1', type: 'image', data: { label: 'Shot 1 KF', mode: 'image-to-image', prompt: 'Wide alley', aspectRatio: '9:16', model: 'nano-banana-3' } },
        { id: 'vid-1', type: 'video', data: { label: 'Shot 1', mode: 'image-to-video', prompt: 'Push in', aspectRatio: '9:16', durationSec: 5, model: 'happywan-i2v' } },
        { id: 'aud-1', type: 'audio', data: { label: 'VO 1', dialogueText: 'Watch the rooftops.', model: 'minimax-speech-02' } },
        { id: 'ed-1', type: 'editor', data: { label: 'Final Stitch', aspectRatio: '9:16' } },
      ],
      edges: [
        { id: 'e1', source: 'script-1', target: 'img-kf1' },
        { id: 'e2', source: 'img-cast', target: 'img-kf1', targetHandle: 'reference' },
        { id: 'e3', source: 'img-kf1', target: 'vid-1', targetHandle: 'first_frame' },
        { id: 'e4', source: 'vid-1', target: 'ed-1' },
        { id: 'e5', source: 'aud-1', target: 'ed-1' },
      ],
    };

    const report = runTvCanvasAudit(cleanGraph);
    assert.equal(report.passed, true, JSON.stringify(report.issues));
    assert.equal(report.stats.errorCount, 0);
    assert.equal(report.stats.totalVideoDurationSec, 5);
  });

  it('canvas_audit catches dangling edges, broken node refs, missing media inputs, model/mode mismatch, aspect drift, and duration budget violations', () => {
    const brokenGraph: TvCanvasGraphDocument = {
      aspectRatio: '9:16',
      maxDurationSec: 15,
      consistencyLock: { characterSheetNodeId: 'missing-cast-node' },
      nodes: [
        {
          id: 'dir-1',
          type: 'director',
          data: { scriptShots: [{ imageNodeId: 'missing-shot-img' }] },
        },
        {
          id: 'img-i2i-orphan',
          type: 'image',
          data: { mode: 'image-to-image', prompt: 'edit', aspectRatio: '16:9', model: 'happywan-i2v' },
        },
        {
          id: 'vid-i2v-missing',
          type: 'video',
          data: { mode: 'image-to-video', prompt: 'run', aspectRatio: '9:16', durationSec: 10, model: 'nano-banana-3' },
        },
        {
          id: 'vid-lipsync-broken',
          type: 'video',
          data: { mode: 'lipsync', aspectRatio: '9:16', durationSec: 10, model: 'kling-2.1' },
        },
        {
          id: 'ed-empty',
          type: 'editor',
          data: { aspectRatio: '9:16' },
        },
      ],
      edges: [
        { id: 'e-dangling', source: 'ghost-source', target: 'vid-i2v-missing' },
        { id: 'e-self', source: 'dir-1', target: 'dir-1' },
      ],
    };

    const report = runTvCanvasAudit(brokenGraph);
    assert.equal(report.passed, false);
    const codes = new Set(report.issues.map(i => i.code));
    assert.ok(codes.has('dangling_edge_source'), 'must catch dangling edge');
    assert.ok(codes.has('self_loop_edge'), 'must catch self-loop edge');
    assert.ok(codes.has('broken_node_ref'), 'must catch broken consistencyLock / scriptShots node refs');
    assert.ok(codes.has('missing_reference_media'), 'must catch missing reference media inputs');
    assert.ok(codes.has('model_mode_incompatible'), 'must catch model/mode/modality mismatch');
    assert.ok(codes.has('aspect_ratio_drift'), 'must catch aspect ratio drift');
    assert.ok(codes.has('duration_budget_exceeded'), 'must catch total duration budget overflow (20s > 15s)');
  });

  it('interactive_audit passes a clean branching story with multiple reachable endings', () => {
    const cleanStory: TvInternalInteractiveStoryGraph = {
      id: 'story-clean',
      projectId: 'tv-1',
      title: 'Midnight Crossing',
      startNodeId: 'intro',
      nodes: [
        {
          id: 'intro',
          role: 'start',
          choices: [
            { id: 'c-left', label: 'Take bridge', targetNodeId: 'bridge' },
            { id: 'c-right', label: 'Take subway', targetNodeId: 'subway' },
          ],
        },
        { id: 'bridge', role: 'main', nextNodeId: 'end-good' },
        { id: 'subway', role: 'main', nextNodeId: 'end-secret' },
        { id: 'end-good', role: 'ending', ending: { id: 'e1', title: 'Escape', kind: 'good' } },
        { id: 'end-secret', role: 'ending', ending: { id: 'e2', title: 'Hidden Truth', kind: 'secret' } },
      ],
    };

    const report = runTvInteractiveAudit(cleanStory);
    assert.equal(report.passed, true, JSON.stringify(report.issues));
    assert.equal(report.stats.errorCount, 0);
    assert.deepEqual([...report.reachableEndingIds].sort(), ['end-good', 'end-secret']);

    // Converge role + timeoutTargetNodeId (direct and choiceTrigger) are recognized transitions (no false dead_end_branch)
    const convergeTimeoutStory: TvInternalInteractiveStoryGraph = {
      id: 'story-timeout',
      projectId: 'tv-1',
      startNodeId: 's-start',
      nodes: [
        { id: 's-start', role: 'start', choiceTrigger: { mode: 'at_end', timeoutTargetNodeId: 's-conv' }, choices: [] },
        { id: 's-conv', role: 'converge', timeoutTargetNodeId: 's-end' },
        { id: 's-end', role: 'ending', ending: { id: 'e-t', title: 'Timeout Ending', kind: 'neutral' } },
      ],
    };
    const timeoutReport = runTvInteractiveAudit(convergeTimeoutStory);
    assert.equal(timeoutReport.passed, true, JSON.stringify(timeoutReport.issues));
    assert.deepEqual(timeoutReport.reachableEndingIds, ['s-end']);
  });

  it('interactive_audit catches missing start, broken choice targets, orphan scenes, dead ends, missing endings, and inescapable cycles', () => {
    const brokenStory: TvInternalInteractiveStoryGraph = {
      id: 'story-broken',
      projectId: 'tv-1',
      startNodeId: 's1',
      nodes: [
        {
          id: 's1',
          role: 'start',
          choices: [
            { id: 'c-dead', targetNodeId: 's-dead' },
            { id: 'c-loop', targetNodeId: 's-loop-a' },
            { id: 'c-broken', targetNodeId: 'missing-scene' },
          ],
        },
        { id: 's-dead', role: 'main', choices: [] },
        { id: 's-loop-a', role: 'main', nextNodeId: 's-loop-b' },
        { id: 's-loop-b', role: 'main', nextNodeId: 's-loop-a' },
        { id: 's-orphan', role: 'main', nextNodeId: 'end-unreachable' },
        { id: 'end-unreachable', role: 'ending', ending: { id: 'e-u', title: 'Unreachable' } },
      ],
    };

    const report = runTvInteractiveAudit(brokenStory);
    assert.equal(report.passed, false);
    const codes = new Set(report.issues.map(i => i.code));
    assert.ok(codes.has('broken_choice_target'), 'must catch broken choice target');
    assert.ok(codes.has('dead_end_branch'), 'must catch dead-end branch');
    assert.ok(codes.has('orphan_scene'), 'must catch orphan scene');
    assert.ok(codes.has('unreachable_ending'), 'must catch unreachable ending');
    assert.ok(codes.has('inescapable_cycle'), 'must catch inescapable cycle');
    assert.ok(codes.has('no_reachable_ending'), 'must catch zero reachable endings');

    // Missing start scene & zero endings
    const emptyStoryReport = runTvInteractiveAudit({
      id: 'story-empty',
      projectId: 'tv-1',
      startNodeId: 'missing-start',
      nodes: [{ id: 'only', role: 'main', choices: [] }],
    });
    assert.equal(emptyStoryReport.passed, false);
    const emptyCodes = new Set(emptyStoryReport.issues.map(i => i.code));
    assert.ok(emptyCodes.has('missing_start_scene'));
    assert.ok(emptyCodes.has('missing_endings'));
  });
});

describe('Unified Kernel Dispatcher & OpenTV Internal Service Bridge', () => {
  it('routes studio="tv" across opendesign_discover, project_read/write, verify, studio_action, job_read/write, and present in kernel-dispatcher', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tv-kernel-dispatch-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = new WorkspaceStore(dir);
    const phase1 = new Phase1Service(store, repoRoot, {
      origin: () => 'http://127.0.0.1:4173',
      nativeUrl: () => undefined,
      openProject: async () => {},
      mutation: task => task(),
      cancel: async (_pid, jobId) => ({ id: jobId, state: 'cancelled' }),
    });

    const graph: TvCanvasGraphDocument = {
      aspectRatio: '9:16',
      nodes: [
        { id: 'n1', type: 'script', data: { prompt: 'Opening scene' } },
        { id: 'n2', type: 'image', data: { prompt: 'Key visual', aspectRatio: '9:16', model: 'nano-banana-3' } },
      ],
      edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
    };
    const jobState: Record<string, string> = { 'job-tv-1': 'queued' };
    const tvPort: PilotTvPort = {
      async listProjects() {
        return { projects: [{ projectId: 'p1', canvasId: 'c1', name: 'Demo', revision: '2', nodeCount: 2, edgeCount: 1, embedPath: '/opentv-app/projects/p1/canvas/c1?cloud=1&embed=studio' }] };
      },
      async getCanvas() {
        return { projectId: 'p1', canvasId: 'c1', name: 'Demo', revision: '2', aspectRatio: '9:16', graph, embedPath: '/opentv-app/projects/p1/canvas/c1?cloud=1&embed=studio' };
      },
      async createProject(_a, input) {
        return { projectId: 'p1', canvasId: 'c1', name: input.name, revision: '1', embedPath: '/opentv-app/projects/p1/canvas/c1?cloud=1&embed=studio' };
      },
      async authorCanvas(_a, input) {
        return { requestId: input.requestId, projectId: 'p1', canvasId: 'c1', revision: '3', nodeCount: 2, edgeCount: 1, embedPath: '/opentv-app/projects/p1/canvas/c1?cloud=1&embed=studio', graph };
      },
      async previewQuote(_a, input) {
        const fp = computeTvQuoteFingerprint({ projectId: 'p1', canvasId: 'c1', expectedRevision: '2', batchId: input.batchId, graph });
        return { quoteId: `${fp}sig`, inputFingerprint: fp, baselineCost: '50', retakeCap: '10', confirmed: false, canvasId: 'c1', expectedRevision: '2', batchId: input.batchId };
      },
      async getQuoteStatus() {
        return null;
      },
      async executeStageProduce() {
        throw new Error('must not be called without confirmation');
      },
      async listJobs() {
        return { jobs: [{ jobId: 'job-tv-1', runId: 'run-1', projectId: 'p1', canvasId: 'c1', status: jobState['job-tv-1'] }] };
      },
      async getJob(_a, input) {
        return { jobId: input.jobId, runId: 'run-1', projectId: 'p1', canvasId: 'c1', status: jobState[input.jobId] ?? 'queued' };
      },
      async cancelJob(_a, input) {
        jobState[input.jobId] = 'cancelled';
        return { jobId: input.jobId, runId: 'run-1', projectId: 'p1', canvasId: 'c1', status: 'cancelled' };
      },
    };

    const discoverTv = (await dispatchKernelTool(phase1, 'opendesign_discover', { target: 'studios', action: 'describe', id: 'tv' }, { tvPort })) as Record<string, any>;
    assert.equal(discoverTv.id, 'tv');
    assert.equal(discoverTv.actions.length, 5);
    assert.equal(discoverTv.verifiers.length, 2);

    const readOneHop = (await dispatchKernelTool(phase1, 'opendesign_project_read', { action: 'get', studio: 'tv', projectId: 'p1', nodeId: 'n2' }, { tvPort })) as Record<string, any>;
    assert.equal(readOneHop.view, 'one_hop');
    assert.equal(readOneHop.neighbors.length, 1);

    const verified = (await dispatchKernelTool(phase1, 'opendesign_verify', { studio: 'tv', projectId: 'p1', verifier: 'canvas_audit' }, { tvPort })) as Record<string, any>;
    assert.equal(verified.passed, true);

    const jobRead = (await dispatchKernelTool(phase1, 'opendesign_job_read', { studio: 'tv', action: 'status', jobId: 'job-tv-1' }, { tvPort })) as Record<string, any>;
    assert.equal(jobRead.job.status, 'queued');

    const jobCancel = (await dispatchKernelTool(phase1, 'opendesign_job_write', { studio: 'tv', action: 'cancel', jobId: 'job-tv-1', requestId: 'req-c1' }, { tvPort })) as Record<string, any>;
    assert.equal(jobCancel.job.status, 'cancelled');

    const presented = (await dispatchKernelTool(phase1, 'opendesign_present', { target: 'artifact', studio: 'tv', projectId: 'p1' }, { tvPort })) as Record<string, any>;
    assert.equal(presented.artifact.kind, 'web');
    assert.match(presented.previewUrl, /\/opentv-app\/projects\/p1\/canvas\/c1\?cloud=1&embed=studio$/);
  });

  it('OpenTV internal routes enforce token auth, AI output-slot rejection, quote confirmation + <=20% retake cap, and deprecate legacy tv_* for SuperAgent', async () => {
    const token = 'test-internal-service-token-1234567890';
    const graph: TvCanvasGraphDocument = {
      aspectRatio: '9:16',
      nodes: [{ id: 'shot-1', type: 'video', data: { prompt: 'Scene', durationSec: 5, model: 'happywan-i2v', estimatedCredits: 100 } }],
      edges: [],
    };
    // Simulate PostgreSQL jsonb::text formatting (spaces + length-first key order, different from canonicalTvGraphJson)
    const pgGraphText = '{ "edges": [], "nodes": [ { "id": "shot-1", "data": { "model": "happywan-i2v", "prompt": "Scene", "durationSec": 5, "estimatedCredits": 100 }, "type": "video" } ], "aspectRatio": "9:16" }';
    const fp = pilotQuoteFingerprint('p1', { canvasId: 'c1', expectedRevision: '1', batchId: 'b1' }, pgGraphText);
    assert.equal(
      fp,
      computeTvQuoteFingerprint({
        projectId: 'p1',
        canvasId: 'c1',
        expectedRevision: '1',
        batchId: 'b1',
        graph,
        rawGraphText: pgGraphText,
      }),
      'computeTvQuoteFingerprint with rawGraphText must match pilot/quotes.ts fingerprint() byte-for-byte',
    );
    let quoteConfirmedInDb = false;
    let reservedCost = 0n;
    const insertedJobs: string[] = [];
    let persistedAspectRatio: string | undefined;
    const interactiveWrites: Array<{ projectId: string; storyId: string }> = [];
    const interactiveRows = new Map<string, { project_id: string; story_id: string; draft: Record<string, unknown> }>([
      ['story-existing', { project_id: 'p1', story_id: 'story-existing', draft: { title: 'Ep 1', startNodeId: 's1', nodes: [] } }],
      ['story-other-proj', { project_id: 'p-other', story_id: 'story-other-proj', draft: { title: 'Other', startNodeId: 's1', nodes: [] } }],
    ]);

    const mockClient = {
      async query(sql: string, params: unknown[] = []) {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
        if (sql.includes('INSERT INTO tv_projects')) {
          return { rows: [{ id: 'p-ar', title: String(params[2]), name: String(params[2]), createdAt: new Date() }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO tv_canvases')) {
          return { rows: [{ id: 'c-ar', revision: '1', graph: { name: 'Canvas 1' } }], rowCount: 1 };
        }
        if (sql.includes("jsonb_build_object('aspectRatio'")) {
          persistedAspectRatio = String(params[3]);
          return { rows: [{ revision: '2' }], rowCount: 1 };
        }
        if (sql.includes('FROM tv_canvases') && sql.includes('FOR SHARE')) {
          return { rows: [{ graph, graph_text: pgGraphText, revision: '1' }], rowCount: 1 };
        }
        if (sql.includes('FROM tv_quote_confirmations') && sql.includes('FOR UPDATE')) {
          if (!quoteConfirmedInDb) return { rows: [], rowCount: 0 };
          return {
            rows: [{ input_fingerprint: fp, baseline_cost: '100', reserved_cost: String(reservedCost), execution_id: fp }],
            rowCount: 1,
          };
        }
        if (sql.includes('INSERT INTO tv_dag_runs')) {
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('UPDATE tv_quote_confirmations SET reserved_cost')) {
          const cost = BigInt(String(params[4]));
          if (cost <= 0n || cost > 100n / 5n - reservedCost) return { rows: [], rowCount: 0 };
          reservedCost += cost;
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO tv_jobs')) {
          insertedJobs.push(String(params[1]));
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('SELECT job_id FROM tv_jobs')) {
          return { rows: insertedJobs.map(id => ({ job_id: id })), rowCount: insertedJobs.length };
        }
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };

    const mockPool = {
      async query(sql: string, params: unknown[] = []) {
        if (sql.includes('SELECT title FROM tv_projects')) {
          return { rows: [{ title: 'Demo TV' }], rowCount: 1 };
        }
        if (sql.includes('FROM tv_canvases')) {
          return { rows: [{ canvas_id: 'c1', graph, graph_text: pgGraphText, revision: '1' }], rowCount: 1 };
        }
        if (sql.includes('FROM tv_quote_confirmations q')) {
          const memberFilter = params[3] as string | null;
          if (!quoteConfirmedInDb || (memberFilter && memberFilter !== 'm-1')) {
            return { rows: [], rowCount: 0 };
          }
          return {
            rows: [{
              quote_id: String(params[2]),
              batch_id: 'b1',
              input_fingerprint: fp,
              baseline_cost: '100',
              reserved_cost: String(reservedCost),
              revoked_at: null,
              expires_at: new Date(Date.now() + 3_600_000),
              canvas_id: 'c1',
              revision: '1',
            }],
            rowCount: 1,
          };
        }
        if (sql.includes('SELECT story_id, project_id, draft FROM tv_interactive_stories')) {
          const proj = String(params[1]);
          const sid = params[2] as string | null | undefined;
          const matching = [...interactiveRows.values()].filter(r => r.project_id === proj && (!sid || r.story_id === sid));
          return { rows: matching, rowCount: matching.length };
        }
        if (sql.includes('INSERT INTO tv_interactive_stories')) {
          assert.ok(sql.includes('ON CONFLICT (workspace_id, story_id)'), 'must match 0007_interactive.sql PRIMARY KEY (workspace_id, story_id)');
          assert.ok(sql.includes('WHERE tv_interactive_stories.project_id = EXCLUDED.project_id'), 'must guard project_id on upsert');
          const proj = String(params[1]);
          const sid = String(params[2]);
          const existing = interactiveRows.get(sid);
          if (existing && existing.project_id !== proj) {
            return { rows: [], rowCount: 0 };
          }
          interactiveWrites.push({ projectId: proj, storyId: sid });
          interactiveRows.set(sid, { project_id: proj, story_id: sid, draft: JSON.parse(String(params[3])) });
          return { rows: [{ story_id: sid }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      async connect() {
        return mockClient;
      },
    } as unknown as Pool;

    const app = internalSuperAgentRoutes(mockPool, token);

    // 1. Unauthorized without x-internal-service-token
    const unauth = await app.request('/health');
    assert.equal(unauth.status, 401);

    // 2. Canvas author rejects AI media output slot write (including real OpenTV takeHistory & nested arrays) at service layer
    for (const badData of [
      { outputUrl: 'https://forged.example/x.png' },
      { takeHistory: [{ id: 't1', outputAssets: [{ id: 'a1' }] }] },
      { nested: { items: [{ outputAssets: [{ id: 'a2' }] }] } },
    ]) {
      const badAuthor = await app.request('/projects/p1/canvas/author', {
        method: 'POST',
        headers: { [INTERNAL_SERVICE_TOKEN_HEADER]: token, 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: 'r1',
          workspaceId: 'ws-1',
          projectId: 'p1',
          expectedRevision: '1',
          graph: { nodes: [{ id: 'n1', type: 'image', data: badData }], edges: [] },
        }),
      });
      assert.equal(badAuthor.status, 400, `Expected 400 for forbidden data ${JSON.stringify(badData)}`);
    }

    // 2b. GET /canvas returns rawGraphText matching PostgreSQL graph::text
    const readCanvasRes = await app.request('/projects/p1/canvas?workspaceId=ws-1&canvasId=c1', {
      headers: { [INTERNAL_SERVICE_TOKEN_HEADER]: token },
    });
    assert.equal(readCanvasRes.status, 200);
    const canvasPayload = (await readCanvasRes.json()) as { rawGraphText?: string };
    assert.equal(canvasPayload.rawGraphText, pgGraphText);

    // 2c. POST /canvases persists aspectRatio on initial canvas graph
    const createdCanvas = await app.request('/canvases', {
      method: 'POST',
      headers: { [INTERNAL_SERVICE_TOKEN_HEADER]: token, 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: 'r-create-ar',
        workspaceId: 'ws-1',
        name: 'Vertical Short',
        aspectRatio: '9:16',
      }),
    });
    assert.equal(createdCanvas.status, 201);
    assert.equal(persistedAspectRatio, '9:16');

    // 3. Quote preview returns exact baseline + 20% retake cap with 0 jobs inserted
    const preview = await app.request('/projects/p1/quotes/preview', {
      method: 'POST',
      headers: { [INTERNAL_SERVICE_TOKEN_HEADER]: token, 'content-type': 'application/json' },
      body: JSON.stringify({
        workspaceId: 'ws-1',
        memberId: 'm-1',
        projectId: 'p1',
        canvasId: 'c1',
        expectedRevision: '1',
        batchId: 'b1',
      }),
    });
    assert.equal(preview.status, 200);
    const quoteCard = (await preview.json()) as { quoteId: string; baselineCost: string; retakeCap: string };
    assert.equal(quoteCard.baselineCost, '100');
    assert.equal(quoteCard.retakeCap, '20');
    assert.equal(insertedJobs.length, 0);

    // 4. Produce without human confirmation in tv_quote_confirmations -> 409, 0 jobs
    const unconfirmedProduce = await app.request('/projects/p1/produce', {
      method: 'POST',
      headers: { [INTERNAL_SERVICE_TOKEN_HEADER]: token, 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: 'r-prod-1',
        workspaceId: 'ws-1',
        memberId: 'm-1',
        projectId: 'p1',
        canvasId: 'c1',
        expectedRevision: '1',
        batchId: 'b1',
        quoteId: quoteCard.quoteId,
      }),
    });
    assert.equal(unconfirmedProduce.status, 409);
    assert.equal(insertedJobs.length, 0);

    // 5. After human confirmation, retake over 20% cap (25 > 20) fails with 409 and 0 jobs
    quoteConfirmedInDb = true;
    const overRetake = await app.request('/projects/p1/produce', {
      method: 'POST',
      headers: { [INTERNAL_SERVICE_TOKEN_HEADER]: token, 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: 'r-retake-big',
        workspaceId: 'ws-1',
        memberId: 'm-1',
        projectId: 'p1',
        canvasId: 'c1',
        expectedRevision: '1',
        batchId: 'b1',
        quoteId: quoteCard.quoteId,
        stage: 'retake',
        targetNodeId: 'shot-1',
        retakeCost: '25',
      }),
    });
    assert.equal(overRetake.status, 409);
    assert.equal(insertedJobs.length, 0);

    // 6. Retake within 20% cap (20 <= 20) succeeds and inserts 1 job
    const okRetake = await app.request('/projects/p1/produce', {
      method: 'POST',
      headers: { [INTERNAL_SERVICE_TOKEN_HEADER]: token, 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: 'r-retake-ok',
        workspaceId: 'ws-1',
        memberId: 'm-1',
        projectId: 'p1',
        canvasId: 'c1',
        expectedRevision: '1',
        batchId: 'b1',
        quoteId: quoteCard.quoteId,
        stage: 'retake',
        targetNodeId: 'shot-1',
        retakeCost: '20',
      }),
    });
    assert.equal(okRetake.status, 202);
    assert.equal(insertedJobs.length, 1);

    // 6b. GET /quotes/:quoteId scopes by x-od-member-id
    const otherMemberQuote = await app.request(`/projects/p1/quotes/${quoteCard.quoteId}?workspaceId=ws-1`, {
      headers: { [INTERNAL_SERVICE_TOKEN_HEADER]: token, 'x-od-member-id': 'm-other' },
    });
    assert.equal(otherMemberQuote.status, 404);
    const ownerQuote = await app.request(`/projects/p1/quotes/${quoteCard.quoteId}?workspaceId=ws-1`, {
      headers: { [INTERNAL_SERVICE_TOKEN_HEADER]: token, 'x-od-member-id': 'm-1' },
    });
    assert.equal(ownerQuote.status, 200);

    // 6c. Interactive story read-only get/list perform 0 DB writes, and cross-project upsert returns 409
    const listStoriesRes = await app.request('/projects/p1/interactive?workspaceId=ws-1&list=1', {
      headers: { [INTERNAL_SERVICE_TOKEN_HEADER]: token },
    });
    assert.equal(listStoriesRes.status, 200);
    assert.equal(((await listStoriesRes.json()) as { stories: unknown[] }).stories.length, 1);

    const postGetRes = await app.request('/projects/p1/interactive', {
      method: 'POST',
      headers: { [INTERNAL_SERVICE_TOKEN_HEADER]: token, 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1', subAction: 'get', params: { storyId: 'story-existing' } }),
    });
    assert.equal(postGetRes.status, 200);
    assert.equal(interactiveWrites.length, 0, 'POST interactive with subAction=get must never write to DB');

    const conflictWriteRes = await app.request('/projects/p1/interactive', {
      method: 'POST',
      headers: { [INTERNAL_SERVICE_TOKEN_HEADER]: token, 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1', subAction: 'save', params: { storyId: 'story-other-proj', story: { title: 'Hijack' } } }),
    });
    assert.equal(conflictWriteRes.status, 409, 'Upsert targeting another project storyId must return 409');
    assert.equal(interactiveWrites.length, 0);

    const okWriteRes = await app.request('/projects/p1/interactive', {
      method: 'POST',
      headers: { [INTERNAL_SERVICE_TOKEN_HEADER]: token, 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-1', subAction: 'save', params: { storyId: 'story-existing', story: { title: 'Updated Ep 1' } } }),
    });
    assert.equal(okWriteRes.status, 200);
    assert.equal(interactiveWrites.length, 1);

    // 7. Legacy /pilot/sessions/:session/turns rejects SuperAgent sessions with 410 LEGACY_TV_TOOLS_DEPRECATED
    const legacyPilotToken = 'p'.repeat(32);
    const legacyApp = openTvPilotRouter(
      mockPool,
      {} as never,
      { OPENTV_PILOT_SERVICE_TOKEN: legacyPilotToken, SESSION_SECRET: 's'.repeat(32) },
    );
    const deprecatedRes = await legacyApp.request('/pilot/sessions/pilot-1/turns', {
      method: 'POST',
      headers: {
        'x-opentv-pilot-service-token': legacyPilotToken,
        'x-opendesign-super-agent': '1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'tv_get_canvas', arguments: { canvasId: 'c1' } }),
    });
    assert.equal(deprecatedRes.status, 410);
    assert.equal(((await deprecatedRes.json()) as { error?: string }).error, 'LEGACY_TV_TOOLS_DEPRECATED');
  });
});
