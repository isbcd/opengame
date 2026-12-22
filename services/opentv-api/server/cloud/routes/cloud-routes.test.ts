import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import type { Pool } from 'pg';
import { cloudPrefix, type WorkspaceActor } from '../../../../../packages/opentv-shared/cloud-contracts.ts';
import type { InteractiveStoryDocument } from '../../../../../packages/opentv-shared/interactive-types.ts';
import { digest, type Amr } from '../auth/amr.ts';
import type { CloudEnv } from '../auth/session.ts';
import { Denied } from '../pilot/access.ts';
import { media as pilotMedia } from '../pilot/media.ts';
import { canonicalQuoteNodeScope, parseQuoteNodeScope, planQuotedSteps, quotes } from '../pilot/quotes.ts';
import type { Storage } from '../storage/index.ts';
import type { Transport } from '../workers/gen/queue.ts';
import { classifyAdaptError, execute, failed as markAdaptFailed, sanitizeFailureText, type Ticket } from './adapt/jobs.ts';
import { initial, session as adaptSession } from './adapt/store.ts';
import { services as adaptServices } from './adapt/worker.ts';
import { stores } from './assets/media.ts';
import { generation } from './generation/index.ts';
import { interactive, projectInteractive } from './interactive/index.ts';
import { projects } from './projects/index.ts';
import { sculta } from './sculta/index.ts';

const TEST_ACTOR: WorkspaceActor = {
  appUserId: 'u-1',
  workspaceId: 'ws-1',
  memberId: 'm-1',
  role: 'owner',
  writable: true,
};

function withActor(app: Hono<CloudEnv>, sessionSecret = 'session-secret-123456') {
  app.use('*', async (c, next) => {
    c.set('actor', TEST_ACTOR);
    c.set('sessionSecret', sessionSecret);
    await next();
  });
  return app;
}

describe('OpenTV Cloud Routes Integration (T1-02, T1-04, T1-05, T1-06, T1-08)', () => {
  it('T1-02 + T1-05 + T1-08: mounts all 15+ project-scoped interactive endpoints without hijacking /projects/:project or /projects/templates, updates project aspectRatio, defaults Canvas N, and serves Sculta presets', async () => {
    const stories = new Map<string, { project_id: string; story_id: string; draft: Record<string, unknown> }>();
    const canvasesByProject = new Map<string, Array<{ id: string; graph: Record<string, unknown>; nodePositions: Record<string, unknown>; revision: string }>>([
      ['p1', [{ id: 'c1', graph: { name: 'Canvas 1', nodes: [{ id: 'n1', type: 'image', data: { label: 'Opening', prompt: 'Rain' } }], edges: [] }, nodePositions: {}, revision: '1' }]],
    ]);
    const releases = new Map<string, Array<{ release_id: string; published_at: Date; revoked_at: Date | null; snapshot: Record<string, unknown> }>>();
    let projectTitle = 'Neon Drama';
    let deletedProjectId: string | null = null;
    let updatedAspectRatio: string | null = null;

    const fakeStorage = {
      async signGet(key: string) {
        return `https://signed.example.test/${encodeURIComponent(key)}`;
      },
    } as unknown as Storage;

    const client = {
      async query(sql: string, params: unknown[] = []) {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
        if (sql.includes('SELECT project_id AS id, title, title AS name') && sql.includes('FROM tv_projects')) {
          const projectId = String(params[1]);
          if (projectId !== 'p1') return { rows: [], rowCount: 0 };
          return { rows: [{ id: 'p1', title: projectTitle, name: projectTitle, createdAt: '2026-12-21T00:00:00.000Z' }], rowCount: 1 };
        }
        if (sql.includes('UPDATE tv_projects SET title = $3')) {
          projectTitle = String(params[2]);
          return { rows: [{ id: String(params[1]), title: projectTitle, name: projectTitle, createdAt: '2026-12-21T00:00:00.000Z' }], rowCount: 1 };
        }
        if (sql.includes('UPDATE tv_canvases') && sql.includes("'{aspectRatio}'")) {
          updatedAspectRatio = String(params[2]);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('UPDATE tv_canvases SET graph=jsonb_set(graph,\'{nodes}\'')) {
          const list = canvasesByProject.get(String(params[1])) ?? [];
          const addedNode = params[3] as Record<string, unknown>;
          if (list[0]) {
            const nodes = Array.isArray(list[0].graph.nodes) ? [...(list[0].graph.nodes as unknown[])] : [];
            nodes.push(addedNode);
            list[0].graph = { ...list[0].graph, nodes };
          }
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('SELECT 1 FROM tv_projects') && sql.includes('FOR UPDATE')) {
          return String(params[1]) === 'p1' ? { rows: [{ '?column?': 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
        }
        if (sql.includes('UPDATE tv_upload_sessions')) return { rows: [], rowCount: 0 };
        if (sql.includes('DELETE FROM tv_projects')) {
          deletedProjectId = String(params[1]);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('SELECT graph FROM tv_canvases WHERE workspace_id = $1 AND project_id = $2')) {
          const list = canvasesByProject.get(String(params[1])) ?? [];
          return { rows: list.map(item => ({ graph: item.graph })), rowCount: list.length };
        }
        if (sql.includes('INSERT INTO tv_canvases')) {
          const projectId = String(params[1]);
          const canvasId = String(params[2]);
          const graph = params[3] as Record<string, unknown>;
          const nodePositions = (params[4] ?? {}) as Record<string, unknown>;
          const list = canvasesByProject.get(projectId) ?? [];
          const created = { id: canvasId, graph, nodePositions, revision: '1' };
          list.push(created);
          canvasesByProject.set(projectId, list);
          return { rows: [created], rowCount: 1 };
        }
        if (sql.includes('SELECT canvas_id,graph,revision FROM tv_canvases') || sql.includes('SELECT canvas_id, graph, revision::text FROM tv_canvases')) {
          const list = canvasesByProject.get(String(params[1])) ?? [];
          const found = list[0];
          return found ? { rows: [{ canvas_id: found.id, graph: found.graph, revision: found.revision }], rowCount: 1 } : { rows: [], rowCount: 0 };
        }
        if (sql.includes('UPDATE tv_canvases SET graph=$4')) {
          const list = canvasesByProject.get(String(params[1])) ?? [];
          if (list[0]) {
            list[0].graph = params[3] as Record<string, unknown>;
            list[0].revision = String(Number(list[0].revision) + 1);
          }
          return { rows: [{ revision: list[0]?.revision ?? '2' }], rowCount: 1 };
        }
        if (sql.includes('SELECT 1 FROM tv_canvases')) {
          return { rows: [{ '?column?': 1 }], rowCount: 1 };
        }
        if (sql.includes('SELECT p.title, s.story_id, s.project_id, s.draft FROM tv_projects p')) {
          const projectFilter = params[1] as string | undefined;
          if (projectFilter && projectFilter !== 'p1') return { rows: [], rowCount: 0 };
          const matching = [...stories.values()].filter(s => !projectFilter || s.project_id === projectFilter);
          if (matching.length === 0) {
            return { rows: [{ title: projectTitle, story_id: null, project_id: 'p1', draft: null }], rowCount: 1 };
          }
          return {
            rows: matching.map(s => ({ title: projectTitle, story_id: s.story_id, project_id: s.project_id, draft: s.draft })),
            rowCount: matching.length,
          };
        }
        if (sql.includes('SELECT project_id, story_id, draft FROM tv_interactive_stories')) {
          const storyId = String(params[1]);
          const projectId = params[2] as string | undefined;
          const row = stories.get(storyId);
          if (!row || (projectId && row.project_id !== projectId)) return { rows: [], rowCount: 0 };
          return { rows: [row], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO tv_interactive_stories')) {
          const projectId = String(params[1]);
          const storyId = String(params[2]);
          const draft = params[3] as Record<string, unknown>;
          stories.set(storyId, { project_id: projectId, story_id: storyId, draft });
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('UPDATE tv_interactive_stories SET draft=$4')) {
          const projectId = String(params[1]);
          const storyId = String(params[2]);
          const draft = params[3] as Record<string, unknown>;
          const existing = stories.get(storyId);
          if (!existing || existing.project_id !== projectId) return { rows: [], rowCount: 0 };
          stories.set(storyId, { project_id: projectId, story_id: storyId, draft });
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('DELETE FROM tv_interactive_stories')) {
          stories.delete(String(params[1]));
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO tv_interactive_releases')) {
          const storyId = String(params[1]);
          const releaseId = String(params[2]);
          const snapshot = params[3] as Record<string, unknown>;
          const now = new Date();
          const list = releases.get(storyId) ?? [];
          list.unshift({ release_id: releaseId, published_at: now, revoked_at: null, snapshot });
          releases.set(storyId, list);
          return { rows: [{ published_at: now }], rowCount: 1 };
        }
        if (sql.includes('SELECT release_id, published_at, revoked_at')) {
          const list = releases.get(String(params[1])) ?? [];
          return {
            rows: list.map(r => ({
              release_id: r.release_id,
              published_at: r.published_at,
              revoked_at: r.revoked_at,
              revision: r.snapshot.revision,
              version: 1,
            })),
            rowCount: list.length,
          };
        }
        if (sql.includes('UPDATE tv_interactive_releases SET revoked_at')) {
          const storyId = String(params[1]);
          const list = releases.get(storyId) ?? [];
          const revoked: Array<{ release_id: string }> = [];
          for (const entry of list) {
            if (!entry.revoked_at) {
              entry.revoked_at = new Date();
              revoked.push({ release_id: entry.release_id });
            }
          }
          return { rows: revoked, rowCount: revoked.length };
        }
        if (sql.includes('DELETE FROM tv_project_assets')) return { rows: [], rowCount: 0 };
        if (sql.includes('SELECT 1')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };

    const db = {
      query: client.query.bind(client),
      connect: async () => client,
    } as unknown as Pool;
    stores.set(db, fakeStorage);

    const app = withActor(new Hono<CloudEnv>());
    // Exact route mounting order from server/cloud/routes/index.ts
    app.route(cloudPrefix + '/projects/:project/interactive', projectInteractive(db, 'https://preview.example.test'));
    app.route(cloudPrefix + '/projects', projects(db, async () => new Response('offline', { status: 503 })));
    app.route(cloudPrefix + '/interactive', interactive(db, 'https://preview.example.test'));
    app.route(cloudPrefix + '/3d/sculta', sculta(db));

    // Verify zero hijacking of /projects/:project and /projects/templates
    const getProjRes = await app.request(cloudPrefix + '/projects/p1');
    assert.equal(getProjRes.status, 200);
    assert.equal(((await getProjRes.json()) as { project: { id: string } }).project.id, 'p1');

    const getTemplatesRes = await app.request(cloudPrefix + '/projects/templates');
    assert.equal(getTemplatesRes.status, 200);
    const tplBody = (await getTemplatesRes.json()) as { templates: Array<{ id: string }> };
    assert.ok(tplBody.templates.some(t => t.id === 'tpl-short-drama-9x16'));

    const patchAspectRes = await app.request(cloudPrefix + '/projects/p1', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ aspectRatio: '16:9' }),
    });
    assert.equal(patchAspectRes.status, 200);
    assert.equal(updatedAspectRatio, '16:9');

    // T1-08: POST /projects/:project/canvases assigns readable Canvas N when name is omitted
    const newCanvasRes = await app.request(cloudPrefix + '/projects/p1/canvases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ graph: { nodes: [], edges: [] } }),
    });
    assert.equal(newCanvasRes.status, 201);
    const newCanvasBody = (await newCanvasRes.json()) as { id: string; graph: { name?: string } };
    assert.equal(newCanvasBody.graph.name, 'Canvas 2');

    // T1-08: GET /3d/sculta/presets returns valid presets list instead of 404
    const presetsRes = await app.request(cloudPrefix + '/3d/sculta/presets');
    assert.equal(presetsRes.status, 200);
    const presetsBody = (await presetsRes.json()) as { presets: Array<{ id: string; code: string }> };
    assert.ok(presetsBody.presets.length >= 5);
    assert.ok(presetsBody.presets.every(p => p.id && p.code));

    // T1-02: Exercise all project-scoped interactive sub-endpoints 1:1 with frontend api/interactive.ts
    const base = `${cloudPrefix}/projects/p1/interactive`;

    // 1. GET /projects/:project/interactive
    const listRes = await app.request(base);
    assert.equal(listRes.status, 200);
    assert.deepEqual(((await listRes.json()) as { stories: unknown[] }).stories, []);

    // 2. POST /projects/:project/interactive (create from template)
    const createRes = await app.request(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'template', templateId: 'fork-road', title: 'Fork Road Test' }),
    });
    assert.equal(createRes.status, 201);
    let currentStory = ((await createRes.json()) as { story: InteractiveStoryDocument }).story;
    assert.equal(currentStory.projectId, 'p1');
    const storyBase = `${base}/${encodeURIComponent(currentStory.id)}`;
    const firstNodeId = currentStory.nodes[0].id;

    // 3. POST /projects/:project/interactive/import-canvas
    const importCanvasRes = await app.request(`${base}/import-canvas`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ canvasId: 'c1', title: 'From Canvas' }),
    });
    assert.equal(importCanvasRes.status, 201);

    // 4. POST /projects/:project/interactive/import-manifest
    const importManifestRes = await app.request(`${base}/import-manifest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'From Manifest',
        manifest: currentStory,
      }),
    });
    assert.equal(importManifestRes.status, 201);

    // 5. GET /projects/:project/interactive/:story
    const getStoryRes = await app.request(storyBase);
    assert.equal(getStoryRes.status, 200);
    currentStory = ((await getStoryRes.json()) as { story: InteractiveStoryDocument }).story;

    // 6. PUT /projects/:project/interactive/:story
    const putStoryRes = await app.request(storyBase, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ story: { ...currentStory, title: 'Fork Road Saved' } }),
    });
    assert.equal(putStoryRes.status, 200);
    currentStory = ((await putStoryRes.json()) as { story: InteractiveStoryDocument }).story;
    assert.equal(currentStory.title, 'Fork Road Saved');

    // 7. POST /:story/swap-media
    const swapRes = await app.request(`${storyBase}/swap-media`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        nodeId: firstNodeId,
        media: { kind: 'placeholder', durationMs: 6000, placeholderConfirmed: true },
      }),
    });
    assert.equal(swapRes.status, 200);

    // 8. POST /:story/revert-media
    const revertRes = await app.request(`${storyBase}/revert-media`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: firstNodeId }),
    });
    assert.equal(revertRes.status, 200);

    // 9. POST /:story/fix-timing
    const fixTimingRes = await app.request(`${storyBase}/fix-timing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: firstNodeId }),
    });
    assert.equal(fixTimingRes.status, 200);

    // 10. POST /:story/canvas-link
    const linkRes = await app.request(`${storyBase}/canvas-link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: firstNodeId, canvasId: 'c1' }),
    });
    assert.equal(linkRes.status, 200);

    // 11. POST /:story/canvas-sync
    const syncRes = await app.request(`${storyBase}/canvas-sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: firstNodeId }),
    });
    assert.equal(syncRes.status, 200);

    // 12. POST /:story/validate
    const validateRes = await app.request(`${storyBase}/validate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(validateRes.status, 200);

    // 13. POST /:story/simulate
    const simulateRes = await app.request(`${storyBase}/simulate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(simulateRes.status, 200);

    // 14. POST /:story/export
    const exportRes = await app.request(`${storyBase}/export`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'html', allowPlaceholders: true }),
    });
    assert.equal(exportRes.status, 200);

    // 15. GET/POST/DELETE /:story/share
    const publishRes = await app.request(`${storyBase}/share`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ allowPlaceholders: true }),
    });
    assert.equal(publishRes.status, 201);

    const shareStatusRes = await app.request(`${storyBase}/share`);
    assert.equal(shareStatusRes.status, 200);
    assert.ok(((await shareStatusRes.json()) as { active: unknown }).active);

    const unpublishRes = await app.request(`${storyBase}/share`, { method: 'DELETE' });
    assert.equal(unpublishRes.status, 200);

    // 16-18. POST /:story/generate-node, generate-batch, render-videos (all routed properly, never 404)
    const genNodeRes = await app.request(`${storyBase}/generate-node`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nodeId: firstNodeId, target: 'video' }),
    });
    assert.equal(genNodeRes.status, 402);

    const genBatchRes = await app.request(`${storyBase}/generate-batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'video' }),
    });
    assert.equal(genBatchRes.status, 402);

    const renderRes = await app.request(`${storyBase}/render-videos`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(renderRes.status, 422);

    // 19. DELETE /:story
    const delStoryRes = await app.request(storyBase, { method: 'DELETE' });
    assert.equal(delStoryRes.status, 200);

    // Verify DELETE /projects/p1 still reaches projects(db) without being hijacked
    const delProjRes = await app.request(cloudPrefix + '/projects/p1', { method: 'DELETE' });
    assert.equal(delProjRes.status, 204);
    assert.equal(deletedProjectId, 'p1');
  });

  it('T1-04: pilot/quotes.ts supports subset quote preview/confirm/retake and pilot/media.ts passes through AMR 4xx business errors', async () => {
    const graphText = JSON.stringify({
      nodes: [
        { id: 'shot-1', type: 'video', data: { model: 'happywan-i2v', durationSec: 5 } },
        { id: 'shot-2', type: 'video', data: { model: 'happywan-i2v', durationSec: 2 } },
        { id: 'shot-3', type: 'video', data: { model: 'happywan-i2v', durationSec: 4 } },
      ],
      edges: [],
    });
    let persistedNodeId: string | null = null;
    const confirmedRuns = new Set<string>();
    const insertedJobNodeIds: string[] = [];

    const client = {
      async query(sql: string, params: unknown[] = []) {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
        if (sql.includes('SELECT graph::text, revision::text FROM tv_canvases')) {
          return { rows: [{ graph: graphText, revision: '1' }], rowCount: 1 };
        }
        if (sql.includes('SELECT auth_user_id FROM tv_auth_sessions')) {
          return { rows: [{ auth_user_id: 'auth-u-1' }], rowCount: 1 };
        }
        if (sql.includes('SELECT 1 FROM tv_canvases c JOIN tv_auth_sessions s')) {
          return { rows: [{ '?column?': 1 }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO tv_quote_confirmations')) {
          persistedNodeId = (params[9] as string | null) ?? null;
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('SELECT 1 FROM tv_quote_confirmations')) {
          return { rows: [{ '?column?': 1 }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO tv_dag_runs')) {
          const runId = String(params[3]);
          if (confirmedRuns.has(runId)) return { rows: [], rowCount: 0 };
          confirmedRuns.add(runId);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO tv_jobs')) {
          const nodeIds = params[4] as string[];
          insertedJobNodeIds.push(...nodeIds);
          return { rows: [], rowCount: nodeIds.length };
        }
        if (sql.includes('UPDATE tv_quote_confirmations SET reserved_cost')) {
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };
    const db = { query: client.query.bind(client), connect: async () => client } as unknown as Pool;
    const amrStub = {
      async membership() {
        return TEST_ACTOR;
      },
    } as unknown as Amr;
    const mediaStub = {
      async models() {
        return [];
      },
      async catalog() {
        return [];
      },
      async estimate(_actor: WorkspaceActor, data: unknown) {
        const dur = Number((data as { durationSec?: number }).durationSec ?? 5);
        return BigInt(dur * 20);
      },
    };

    const app = withActor(new Hono<CloudEnv>(), 'browser-session-cookie');
    app.route('/', quotes(db, amrStub, mediaStub, 'quote-secret'));

    // Preview proper subset ['shot-2', 'shot-1']
    const previewRes = await app.request('/projects/p1/quote-confirmations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        canvasId: 'c1',
        expectedRevision: '1',
        batchId: 'b-sub',
        nodeIds: ['shot-2', 'shot-1'],
      }),
    });
    assert.equal(previewRes.status, 200);
    const card = (await previewRes.json()) as { quoteId: string; nodeId?: string; nodeIds?: string[]; baselineCost: string };
    assert.equal(card.nodeId, undefined, 'subset quote card must never leak internal subset:... scope in nodeId');
    assert.deepEqual(card.nodeIds, ['shot-1', 'shot-2']);
    assert.equal(card.baselineCost, '140');

    // Tampered subset on confirm -> 409 QUOTE_CHANGED
    const tamperConfirmRes = await app.request(`/projects/p1/quote-confirmations/${card.quoteId}/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        canvasId: 'c1',
        expectedRevision: '1',
        batchId: 'b-sub',
        nodeIds: ['shot-1', 'shot-3'],
      }),
    });
    assert.equal(tamperConfirmRes.status, 409);

    // Matching subset confirm -> 200, persists subset:shot-1,shot-2 in tv_quote_confirmations.node_id
    const confirmRes = await app.request(`/projects/p1/quote-confirmations/${card.quoteId}/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        canvasId: 'c1',
        expectedRevision: '1',
        batchId: 'b-sub',
        nodeIds: ['shot-1', 'shot-2'],
      }),
    });
    assert.equal(confirmRes.status, 200);
    assert.equal(persistedNodeId, 'subset:shot-1,shot-2');
    assert.deepEqual(insertedJobNodeIds, ['shot-1', 'shot-2']);

    // Retake outside subset -> 400 INVALID_RETAKE
    const badRetakeRes = await app.request(`/projects/p1/quote-confirmations/${card.quoteId}/retakes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        canvasId: 'c1',
        expectedRevision: '1',
        batchId: 'b-sub',
        nodeIds: ['shot-1', 'shot-2'],
        requestId: 'retake-out',
        targetNodeId: 'shot-3',
      }),
    });
    assert.equal(badRetakeRes.status, 400);

    // Retake inside subset -> 200
    const okRetakeRes = await app.request(`/projects/p1/quote-confirmations/${card.quoteId}/retakes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        canvasId: 'c1',
        expectedRevision: '1',
        batchId: 'b-sub',
        nodeIds: ['shot-1', 'shot-2'],
        requestId: 'retake-in',
        targetNodeId: 'shot-2',
      }),
    });
    assert.equal(okRetakeRes.status, 200);

    // Direct pilot/media.ts verification: 4xx preserved & sanitized, 5xx -> 503 MEDIA_UNAVAILABLE
    const amrEnv = { AMR_API_INTERNAL_URL: 'https://amr.internal.test', AMR_INTERNAL_TOKEN: 'tok' };
    const media422 = pilotMedia(amrEnv, async () =>
      new Response(JSON.stringify({ code: 'invalid_resolution', message: '4K unsupported for model at https://internal.local/x' }), {
        status: 422,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await assert.rejects(
      () => media422.estimate(TEST_ACTOR, { model: 'happywan-i2v', resolution: '4K' }),
      (err: unknown) => {
        assert.ok(err instanceof Denied);
        assert.equal(err.status, 422);
        assert.equal(err.message, 'INVALID_RESOLUTION');
        assert.doesNotMatch(err.detail ?? '', /internal\.local/);
        return true;
      },
    );

    const media500 = pilotMedia(amrEnv, async () => new Response('upstream boom', { status: 500 }));
    await assert.rejects(
      () => media500.estimate(TEST_ACTOR, { model: 'happywan-i2v' }),
      (err: unknown) => err instanceof Denied && err.status === 503 && err.message === 'MEDIA_UNAVAILABLE',
    );
  });

  it('T1-06 + T1-08: persists sanitized adapt failure diagnostics into DB and generation/jobs/:id, and emits graceful SSE event: reconnect before expiry', async () => {
    const analysisId = 'an-fail-1';
    const runId = 'run-fail-1';
    const jobId = 'job-adapt-fail-1';
    const doc = initial(analysisId, {
      kind: 'story_text',
      key: 'k1',
      sha: undefined,
      videoUrl: undefined,
      storyText: 'Rainy night cliffhanger',
      title: 'Test Drama',
      aspectRatio: '9:16',
    });
    doc.runs[runId] = {};
    let persistedSourceText = JSON.stringify(doc);
    let jobStatus = 'queued';
    let persistedJobErrorCode: string | null = null;
    let persistedJobErrorMessage: string | null = null;
    let adaptRunStatus = 'queued';

    const client = {
      async query(sql: string, params: unknown[] = []) {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
        if (sql.includes("UPDATE tv_jobs SET status='running'")) {
          jobStatus = 'running';
          return { rows: [{ amr_workspace_member_id: 'm-1', amr_workspace_role: 'owner' }], rowCount: 1 };
        }
        if (sql.includes("SELECT 1 FROM tv_jobs") && sql.includes("status='running'")) {
          return jobStatus === 'running' ? { rows: [{ '?column?': 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
        }
        if (sql.includes('UPDATE tv_jobs') && sql.includes("CASE WHEN status='cancelling'")) {
          jobStatus = 'failed';
          persistedJobErrorCode = typeof params[2] === 'string' ? params[2] : null;
          persistedJobErrorMessage = typeof params[3] === 'string' ? params[3] : null;
          return { rows: [{ status: 'failed' }], rowCount: 1 };
        }
        if (sql.includes('UPDATE tv_dag_runs SET status=$3')) return { rows: [], rowCount: 1 };
        if (sql.includes('UPDATE tv_adapt_runs SET status=$4')) {
          adaptRunStatus = String(params[3]);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('FROM tv_adapt_sources s JOIN tv_adapt_runs r')) {
          return {
            rows: [{
              source_id: analysisId,
              source_kind: 'story_text',
              source_text: persistedSourceText,
              blob_sha256: null,
              run_id: runId,
              status: adaptRunStatus,
              project_id: null,
              created_at: new Date('2026-12-21T00:00:00.000Z'),
            }],
            rowCount: 1,
          };
        }
        if (sql.includes('UPDATE tv_adapt_sources SET source_text=$3')) {
          persistedSourceText = String(params[2]);
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('SELECT source_text FROM tv_adapt_sources')) {
          return { rows: [{ source_text: persistedSourceText }], rowCount: 1 };
        }
        if (sql.includes('SELECT j.job_id AS id')) {
          return {
            rows: [{
              id: jobId,
              runId: jobId,
              projectId: 'adapt-studio',
              canvasId: 'adapt-studio',
              nodeId: 'adapt_analyze',
              status: jobStatus,
              errorCode: persistedJobErrorCode,
              errorMessage: persistedJobErrorMessage,
            }],
            rowCount: 1,
          };
        }
        if (sql.includes('SELECT auth_user_id,app_user_id FROM tv_auth_sessions')) {
          return { rows: [{ auth_user_id: 'auth-u-1', app_user_id: 'u-1' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };
    const db = { query: client.query.bind(client), connect: async () => client } as unknown as Pool;

    // Simulate AMR 404 model unavailable inside adapt worker service
    const workerSvc = adaptServices(
      db,
      {
        AMR_API_INTERNAL_URL: 'https://amr.internal.test',
        AMR_INTERNAL_TOKEN: 'secret-tok',
        OPENTV_ADAPT_MODEL: 'google/gemini-3.8-flash',
      },
      async () => ({}),
      async (input) => {
        const url = String(input);
        if (url.includes('/internal/identity/')) {
          return new Response(
            JSON.stringify({
              active: true,
              status: 'active',
              accessRevokedAt: null,
              authUserId: 'auth-u-1',
              appUserId: 'u-1',
              workspace: {
                workspaceId: 'ws-1',
                workspaceMemberId: 'm-1',
                role: 'owner',
                lifecycleState: 'active',
                effectiveWriteAccess: 'writable',
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ error: { message: 'Model google/gemini-3.8-flash not found at https://secret.internal/v1' } }),
          { status: 404, headers: { 'content-type': 'application/json' } },
        );
      },
    );

    const ticket: Ticket = {
      kind: 'adapt_analyze',
      workspaceId: 'ws-1',
      jobId,
      sessionHash: digest('session-secret'),
      analysisId,
      runId,
      input: {},
    };

    await assert.rejects(() => execute(db, ticket, workerSvc));
    assert.equal(jobStatus, 'failed');
    assert.equal(adaptRunStatus, 'failed');

    // Adapt session detail exposes sanitized errorCode & readable error (no leaked internal URL)
    const state = await adaptSession(db, 'ws-1', analysisId, runId);
    assert.equal(state?.detail.status, 'failed');
    assert.equal(state?.detail.errorCode, 'ADAPT_MODEL_UNAVAILABLE');
    assert.match(state?.detail.error ?? '', /google\/gemini-3\.8-flash/);
    assert.doesNotMatch(state?.detail.error ?? '', /secret\.internal/);

    // GET /generation/jobs/:id surfaces persisted errorCode, error, and message (never bare status: 'failed')
    class FakeSubscriber extends EventEmitter {
      async psubscribe() {}
      disconnect() {}
    }
    const fakeBus = {
      client: {
        duplicate: () => new FakeSubscriber(),
      },
    } as unknown as Transport;

    const genApp = withActor(new Hono<CloudEnv>());
    genApp.route('/generation', generation(db, fakeBus, { sseMaxLifetimeMs: 25, sseHeartbeatMs: 1000 }));

    const failedJobRes = await genApp.request(`/generation/jobs/${jobId}`);
    assert.equal(failedJobRes.status, 200);
    const failedJobBody = (await failedJobRes.json()) as {
      status: string;
      errorCode?: string;
      error?: string;
      message?: string;
    };
    assert.equal(failedJobBody.status, 'failed');
    assert.equal(failedJobBody.errorCode, 'ADAPT_MODEL_UNAVAILABLE');
    assert.ok(failedJobBody.error && failedJobBody.error.includes('google/gemini-3.8-flash'));
    assert.equal(failedJobBody.message, failedJobBody.error);

    // T1-08: SSE stream emits graceful `event: reconnect` before closing at expiry
    const sseRes = await genApp.request('/generation/events?projectId=p1');
    assert.equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    assert.match(sseText, /: connected/);
    assert.match(sseText, /event: reconnect/);
    assert.match(sseText, /"type":"reconnect"/);
    assert.match(sseText, /retry: 1000/);
  });

  it('hardening: batches GET /jobs adapt scans (no N+1), skips adapt scan on non-adapt GET /:id, sanitizes 503/URIs/401/truncated JSON, isolates PG adapt failure TX, and preserves quote reference & transitive dependencies', async () => {
    // 1. sanitizeFailureText redacts postgres/redis/s3 URIs, Basic/Bearer/API keys, and generic fallback hides raw DB errors
    const cleanText = sanitizeFailureText('connect postgres://user:pass@db.internal:5432/tv redis://:pw@cache:6379 s3://bucket/k Basic abc123 sk-secret123456789');
    assert.doesNotMatch(cleanText, /postgres:|redis:|s3:|user:pass|abc123|sk-secret/);
    const generic = classifyAdaptError(new Error('relation "tv_secret_table" does not exist at postgres://u:p@host/db'));
    assert.equal(generic.code, 'ADAPT_JOB_FAILED');
    assert.doesNotMatch(generic.message, /tv_secret_table|postgres/);

    // 2. pilot/media.ts maps upstream 401 -> 503 MEDIA_UPSTREAM_AUTH_FAILED with static fallback detail (never raw upstream code/message) and drops truncated JSON fragments
    const amrEnv = { AMR_API_INTERNAL_URL: 'https://amr.internal.test', AMR_INTERNAL_TOKEN: 'tok' };
    const media401 = pilotMedia(amrEnv, async () =>
      new Response(JSON.stringify({ code: 'INVALID_INTERNAL_SECRET', message: 'bad internal token xyz' }), { status: 401, headers: { 'content-type': 'application/json' } }),
    );
    await assert.rejects(
      () => media401.estimate(TEST_ACTOR, { model: 'happywan-i2v' }),
      (err: unknown) =>
        err instanceof Denied
        && err.status === 503
        && err.message === 'MEDIA_UPSTREAM_AUTH_FAILED'
        && !String(err.detail ?? '').includes('bad internal token'),
    );
    const truncatedJson = '{"error":{"message":"' + 'x'.repeat(5000);
    const mediaTrunc = pilotMedia(amrEnv, async () =>
      new Response(truncatedJson, { status: 422, headers: { 'content-type': 'application/json' } }),
    );
    await assert.rejects(
      () => mediaTrunc.estimate(TEST_ACTOR, { model: 'happywan-i2v' }),
      (err: unknown) => err instanceof Denied && err.status === 422 && !String(err.detail ?? '').startsWith('{'),
    );
    const media500 = pilotMedia(amrEnv, async () =>
      new Response(
        JSON.stringify({ code: 'model_unpriced', message: 'No pricing rule for model at https://amr.internal/p' }),
        { status: 500, headers: { 'content-type': 'application/json' } },
      ),
    );
    await assert.rejects(
      () => media500.estimate(TEST_ACTOR, { model: 'happywan-i2v' }),
      (err: unknown) =>
        err instanceof Denied
        && err.status === 503
        && err.message === 'MEDIA_UNAVAILABLE'
        && String(err.detail ?? '').includes('MODEL_UNPRICED')
        && !String(err.detail ?? '').includes('amr.internal'),
    );

    // 3. canonicalQuoteNodeScope & parseQuoteNodeScope fail closed on nodeIds: [], non-array, malformed subset:
    assert.throws(() => canonicalQuoteNodeScope(undefined, [], ['n1']), (err: unknown) => err instanceof Denied && err.status === 400);
    assert.throws(() => canonicalQuoteNodeScope('subset:a,b', undefined, ['a', 'b']), (err: unknown) => err instanceof Denied && err.status === 400);
    assert.throws(() => parseQuoteNodeScope('subset:'), (err: unknown) => err instanceof Denied && err.status === 400);
    assert.throws(() => parseQuoteNodeScope('subset:a,,b'), (err: unknown) => err instanceof Denied && err.status === 400);

    // 4. planQuotedSteps keeps unpriced reference/director/editor nodes intact and preserves transitive A -> B -> C order
    const chainGraph = {
      nodes: [
        { id: 'txt-1', type: 'text' as const, position: { x: 0, y: 0 }, data: { nodeType: 'text' as const, status: 'idle' as const, label: 'Brief', prompt: 'Hero enters' } },
        { id: 'ref-img', type: 'image' as const, position: { x: 0, y: 0 }, data: { nodeType: 'image' as const, status: 'idle' as const, label: 'Uploaded ref', outputUrl: 'https://cdn.example/ref.png' } },
        { id: 'n-a', type: 'image' as const, position: { x: 0, y: 0 }, data: { nodeType: 'image' as const, status: 'idle' as const, label: 'A', model: 'nano-banana-3', prompt: 'Frame A' } },
        { id: 'n-b', type: 'video' as const, position: { x: 0, y: 0 }, data: { nodeType: 'video' as const, status: 'idle' as const, label: 'B', model: 'happywan', prompt: 'Clip B', durationSec: 5 } },
        { id: 'n-c', type: 'video' as const, position: { x: 0, y: 0 }, data: { nodeType: 'video' as const, status: 'idle' as const, label: 'C', model: 'happywan', prompt: 'Clip C', durationSec: 5 } },
        { id: 'ed-1', type: 'editor' as const, position: { x: 0, y: 0 }, data: { nodeType: 'editor' as const, status: 'idle' as const, label: 'Timeline' } },
      ],
      edges: [
        { id: 'e0', source: 'txt-1', target: 'n-a' },
        { id: 'e1', source: 'ref-img', target: 'n-a' },
        { id: 'e2', source: 'n-a', target: 'n-b' },
        { id: 'e3', source: 'n-b', target: 'n-c' },
        { id: 'e4', source: 'n-c', target: 'ed-1' },
      ],
    };
    const fullSteps = planQuotedSteps(chainGraph, new Set(['n-a', 'n-b', 'n-c']));
    assert.deepEqual(fullSteps.map(s => s.nodeId), ['n-a', 'n-b', 'n-c']);
    assert.deepEqual(fullSteps[0].parents, []);
    assert.deepEqual(fullSteps[1].parents, ['n-a']);
    assert.deepEqual(fullSteps[2].parents, ['n-b']);

    const subsetSteps = planQuotedSteps(chainGraph, new Set(['n-a', 'n-c']));
    assert.deepEqual(subsetSteps.map(s => s.nodeId), ['n-a', 'n-c']);
    assert.deepEqual(subsetSteps[1].parents, ['n-a'], 'subset {A, C} must retain transitive parent A via unquoted B');

    // 5. adapt/jobs.ts failed() persists error_code & error_message directly on tv_jobs in TX1 before diagnostic doc TX2 (no 25P02 rollback)
    let txCount = 0;
    let tx1Committed = false;
    let persistedJobStatus = 'running';
    let persistedErrorCode: string | null = null;
    let persistedErrorMessage: string | null = null;
    const splitTxClient = {
      async query(sql: string, params: unknown[] = []) {
        if (sql === 'BEGIN') {
          txCount += 1;
          return { rows: [], rowCount: 0 };
        }
        if (sql === 'COMMIT') {
          if (txCount === 1) tx1Committed = true;
          return { rows: [], rowCount: 0 };
        }
        if (sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
        if (sql.includes('UPDATE tv_jobs') && sql.includes("CASE WHEN status='cancelling'")) {
          persistedJobStatus = 'failed';
          persistedErrorCode = typeof params[2] === 'string' ? params[2] : null;
          persistedErrorMessage = typeof params[3] === 'string' ? params[3] : null;
          return { rows: [{ status: 'failed' }], rowCount: 1 };
        }
        if (sql.includes('UPDATE tv_dag_runs') || sql.includes('UPDATE tv_adapt_runs')) {
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('FROM tv_adapt_sources s JOIN tv_adapt_runs r')) {
          assert.equal(tx1Committed, true, 'diagnostic doc lookup must run only after TX1 commits');
          throw new Error('simulated PG error in TX2');
        }
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };
    const splitDb = {
      query: splitTxClient.query.bind(splitTxClient),
      connect: async () => splitTxClient,
    } as unknown as Pool;
    await markAdaptFailed(
      splitDb,
      { kind: 'adapt_analyze', workspaceId: 'ws-1', jobId: 'job-tx-split', sessionHash: 'h', analysisId: 'an-tx', runId: 'run-tx', input: {} },
      new Error('upstream failed'),
    );
    assert.equal(persistedJobStatus, 'failed');
    assert.equal(persistedErrorCode, 'ADAPT_JOB_FAILED');
    assert.equal(typeof persistedErrorMessage, 'string');
    assert.ok(String(persistedErrorMessage).length > 0);
    assert.equal(tx1Committed, true);

    // 6. GET /generation/jobs & GET /:id read error_code/error_message directly from tv_jobs (zero tv_adapt_sources full-text scans) and 503 hides raw errors
    let adaptSourceScans = 0;
    const genDb = {
      async query(sql: string, params: unknown[] = []) {
        if (sql.includes('FROM tv_jobs j JOIN tv_dag_runs r')) {
          return {
            rows: [
              { id: 'job-adapt-1', runId: 'r1', projectId: 'adapt-studio', canvasId: 'adapt-studio', nodeId: 'adapt_analyze', status: 'failed', errorCode: 'RATE_LIMITED', errorMessage: 'Rate limited' },
              { id: 'job-adapt-2', runId: 'r2', projectId: 'adapt-studio', canvasId: 'adapt-studio', nodeId: 'adapt_analyze', status: 'failed', errorCode: 'ADAPT_JOB_TIMEOUT', errorMessage: 'Timed out' },
              { id: 'job-normal-1', runId: 'r3', projectId: 'proj-user', canvasId: 'c1', nodeId: 'n1', status: 'failed', errorCode: null, errorMessage: null },
              { id: 'job-normal-2', runId: 'r4', projectId: 'proj-user', canvasId: 'c1', nodeId: 'n2', status: 'failed', errorCode: null, errorMessage: null },
            ],
            rowCount: 4,
          };
        }
        if (sql.includes('FROM tv_adapt_sources')) {
          adaptSourceScans += 1;
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('FROM tv_jobs') && sql.includes('error_code')) {
          return { rows: [{ job_id: String(params[1]), run_id: 'r3', status: 'failed', error_code: null, error_message: null }], rowCount: 1 };
        }
        throw new Error('ECONNREFUSED postgres://secret:pass@db.internal:5432/tv');
      },
      async connect() {
        throw new Error('ECONNREFUSED postgres://secret:pass@db.internal:5432/tv');
      },
    } as unknown as Pool;
    const genApp = withActor(new Hono<CloudEnv>());
    genApp.route('/generation', generation(genDb, {} as unknown as Transport));

    const listRes = await genApp.request('/generation/jobs');
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as Array<{ id: string; errorCode?: string }>;
    assert.equal(adaptSourceScans, 0, 'GET /jobs must read error_code/error_message from tv_jobs without scanning tv_adapt_sources');
    assert.equal(listed.find(j => j.id === 'job-adapt-1')?.errorCode, 'RATE_LIMITED');
    assert.equal(listed.find(j => j.id === 'job-adapt-2')?.errorCode, 'ADAPT_JOB_TIMEOUT');
    assert.equal(listed.find(j => j.id === 'job-normal-1')?.errorCode, 'JOB_EXECUTION_FAILED');

    const nonAdaptSingle = await genApp.request('/generation/job-normal-1');
    assert.equal(nonAdaptSingle.status, 200);
    assert.equal(adaptSourceScans, 0, 'GET /:id must NOT scan tv_adapt_sources');

    const fail503 = await genApp.request('/generation/projects/p1/canvases/c1/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ quoteId: 'q1' }),
    });
    assert.equal(fail503.status, 503);
    const body503 = (await fail503.json()) as { message?: string };
    assert.doesNotMatch(body503.message ?? '', /ECONNREFUSED|postgres|secret/);

    // 7. POST /projects preserves aspectRatio & kind in initial canvas graph; PATCH /projects returns 404 atomically on unknown canvasId
    let insertedCanvasGraph: Record<string, unknown> | null = null;
    let projectTitleMutated = false;
    const projectTxClient = {
      async query(sql: string, params: unknown[] = []) {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
        if (sql.includes('INSERT INTO tv_projects')) {
          return { rows: [{ id: 'p-16x9', title: params[3], name: params[3], createdAt: '2026-01-01T00:00:00Z' }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO tv_canvases')) {
          insertedCanvasGraph = params[3] as Record<string, unknown>;
          return { rows: [{ id: 'c-16x9', revision: '1', graph: insertedCanvasGraph, nodePositions: {} }], rowCount: 1 };
        }
        if (sql.includes('SELECT 1 FROM tv_canvases WHERE workspace_id = $1 AND project_id = $2 AND canvas_id = $3')) {
          return params[2] === 'c-missing' ? { rows: [], rowCount: 0 } : { rows: [{ '?column?': 1 }], rowCount: 1 };
        }
        if (sql.includes('UPDATE tv_projects SET title')) {
          projectTitleMutated = true;
          return { rows: [{ id: params[1], title: params[2], name: params[2], createdAt: '2026-01-01T00:00:00Z' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };
    const projDb = {
      connect: async () => projectTxClient,
      query: projectTxClient.query.bind(projectTxClient),
    } as unknown as Pool;
    const projApp = withActor(new Hono<CloudEnv>());
    projApp.route('/projects', projects(projDb));

    const create16x9 = await projApp.request('/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Seedance Widescreen', aspectRatio: '16:9', kind: 'video' }),
    });
    assert.equal(create16x9.status, 201);
    const created16x9 = (await create16x9.json()) as { project: { aspectRatio?: string; kind?: string }; canvas: { graph?: { aspectRatio?: string; projectKind?: string } } };
    assert.equal(created16x9.project.aspectRatio, '16:9');
    assert.equal(created16x9.project.kind, 'video');
    assert.equal((insertedCanvasGraph as { aspectRatio?: string } | null)?.aspectRatio, '16:9');
    assert.equal((insertedCanvasGraph as { projectKind?: string } | null)?.projectKind, 'video');

    const create4x3 = await projApp.request('/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Classic 4:3 Drama', aspectRatio: '4:3', kind: 'short-drama' }),
    });
    assert.equal(create4x3.status, 201, 'POST /projects must accept client-supported 4:3 aspect ratio');
    assert.equal((insertedCanvasGraph as { aspectRatio?: string } | null)?.aspectRatio, '4:3');

    const create3x4 = await projApp.request('/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Portrait 3:4 Clip', aspectRatio: '3:4', kind: 'video' }),
    });
    assert.equal(create3x4.status, 201, 'POST /projects must accept client-supported 3:4 aspect ratio');
    assert.equal((insertedCanvasGraph as { aspectRatio?: string } | null)?.aspectRatio, '3:4');

    const patchMissingCanvas = await projApp.request('/projects/p-16x9', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Should Not Commit', aspectRatio: '1:1', canvasId: 'c-missing' }),
    });
    assert.equal(patchMissingCanvas.status, 404);
    assert.equal(projectTitleMutated, false, 'unknown canvasId must abort PATCH atomically before mutating project title');
  });
});
