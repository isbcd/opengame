import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  designExportFormatToV2ExportFormat,
  designHttp,
  designProjectsFor,
  dispatchDesignTool,
} from '../design-projects.ts';
import {
  clearCloudTrackingActorCacheForTests,
  installCloudTrackingBridgeHooks,
  runWithCloudTrackingActor,
} from '../gateway/cloud-tracking-context.ts';
import type {
  CloudBridgeExportFinishedEvent,
  CloudTrackingBridgeActor,
  CloudTrackingBridgeHooks,
} from '../shared/cloud-tracking-bridge.ts';

function createTestActor(overrides: Partial<CloudTrackingBridgeActor> = {}): CloudTrackingBridgeActor {
  return {
    accountId: 'acc_design_export_test',
    externalWorkspaceId: 'ws_design_export_test',
    workspaceType: 'personal',
    caller: 'user',
    ...overrides,
  };
}

function createHooksRecorder() {
  const exports: Array<{ actor: CloudTrackingBridgeActor; event: CloudBridgeExportFinishedEvent }> = [];
  const hooks: CloudTrackingBridgeHooks = {
    onWorkCreated() {},
    onWorkUsableReached() {},
    async onTurnStarted() {
      return { isWorkUsableBeforeTurn: false };
    },
    onTurnFinished() {},
    onFeedbackSubmitted() {},
    onExportFinished(actor, event) {
      exports.push({ actor, event });
    },
  };
  return { hooks, exports };
}

test('designExportFormatToV2ExportFormat maps all Design Studio export formats to canonical v2 enums', () => {
  assert.equal(designExportFormatToV2ExportFormat('open-design'), 'source_zip');
  assert.equal(designExportFormatToV2ExportFormat('zip'), 'source_zip');
  assert.equal(designExportFormatToV2ExportFormat('html'), 'html_bundle');
  assert.equal(designExportFormatToV2ExportFormat('pdf'), 'pdf');
  assert.equal(designExportFormatToV2ExportFormat('png'), 'png');
  assert.equal(designExportFormatToV2ExportFormat('pptx'), 'pptx');
  assert.equal(designExportFormatToV2ExportFormat(undefined), 'source_zip');
});

test('HTTP POST /api/design/projects/:id/export emits export_finished on success and failure', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'om-design-export-track-'));
  const { hooks, exports } = createHooksRecorder();
  installCloudTrackingBridgeHooks(hooks);
  clearCloudTrackingActorCacheForTests();

  try {
    const service = designProjectsFor(dir);
    const created = await service.create(
      { requestId: 'req-http-export-1', scenario: 'prototype', title: 'Export Tracking Demo' },
      'http://127.0.0.1:4100',
    );

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const actor = createTestActor({ caller: 'user', traceId: 'trace-http-export' });
      void runWithCloudTrackingActor(actor, dir, () =>
        designHttp(req, res, url, dir, 'http://127.0.0.1', async r => {
          const chunks: Buffer[] = [];
          for await (const chunk of r) chunks.push(Buffer.from(chunk));
          return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        }),
      );
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const okRes = await fetch(`${base}/api/design/projects/${created.id}/export`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ format: 'html' }),
      });
      assert.equal(okRes.status, 200);
      await okRes.arrayBuffer();

      assert.equal(exports.length, 1);
      assert.equal(exports[0].event.studio, 'design');
      assert.equal(exports[0].event.workType, 'prototype');
      assert.equal(exports[0].event.workId, created.id);
      assert.equal(exports[0].event.format, 'html_bundle');
      assert.equal(exports[0].event.caller, 'user');
      assert.equal(exports[0].event.outcome, 'success');
      assert.equal(exports[0].event.attemptNo, 1);
      assert(exports[0].event.exportId.length > 0);
      assert(exports[0].event.durationMs >= 0);

      const failRes = await fetch(`${base}/api/design/projects/${created.id}/export`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ format: 'invalid-format' }),
      });
      assert.equal(failRes.status, 400);
      await failRes.text();

      assert.equal(exports.length, 2);
      assert.equal(exports[1].event.studio, 'design');
      assert.equal(exports[1].event.workType, 'prototype');
      assert.equal(exports[1].event.workId, created.id);
      assert.equal(exports[1].event.outcome, 'failure');
      assert.equal(exports[1].event.failureStage, 'validation');
      assert.equal(exports[1].event.failureCode, 'invalid_project');
      assert.equal(exports[1].event.failureCategory, 'user');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    installCloudTrackingBridgeHooks(null);
    clearCloudTrackingActorCacheForTests();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Agent design tool export emits export_finished with saved exportId and scenario workType', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'om-design-tool-export-track-'));
  const { hooks, exports } = createHooksRecorder();
  installCloudTrackingBridgeHooks(hooks);
  clearCloudTrackingActorCacheForTests();

  try {
    const service = designProjectsFor(dir);
    const created = await service.create(
      { requestId: 'req-tool-export-1', scenario: 'deck', title: 'Pitch Deck' },
      'http://127.0.0.1:4100',
    );

    const actor = createTestActor({
      caller: 'own_agent',
      chatId: 'chat_design_export_1',
    });

    const exported = await runWithCloudTrackingActor(actor, dir, () =>
      dispatchDesignTool(
        'motion_design_project',
        {
          action: 'export',
          projectId: created.id,
          format: 'open-design',
        },
        dir,
        'http://127.0.0.1:4100',
      ),
    ) as { exportId: string };

    assert.equal(exports.length, 1);
    assert.equal(exports[0].event.exportId, exported.exportId);
    assert.equal(exports[0].event.studio, 'design');
    assert.equal(exports[0].event.workType, 'ppt');
    assert.equal(exports[0].event.workId, created.id);
    assert.equal(exports[0].event.format, 'source_zip');
    assert.equal(exports[0].event.caller, 'own_agent');
    assert.equal(exports[0].event.chatId, 'chat_design_export_1');
    assert.equal(exports[0].event.outcome, 'success');

    await assert.rejects(
      () =>
        runWithCloudTrackingActor(actor, dir, () =>
          dispatchDesignTool(
            'motion_design_project',
            {
              action: 'export',
              projectId: created.id,
              format: 'bogus',
            },
            dir,
            'http://127.0.0.1:4100',
          ),
        ),
      /Unsupported export format/,
    );

    assert.equal(exports.length, 2);
    assert.equal(exports[1].event.outcome, 'failure');
    assert.equal(exports[1].event.workType, 'ppt');
    assert.equal(exports[1].event.failureStage, 'validation');
    assert.equal(exports[1].event.failureCode, 'invalid_project');
    assert.equal(exports[1].event.failureCategory, 'user');
  } finally {
    installCloudTrackingBridgeHooks(null);
    clearCloudTrackingActorCacheForTests();
    await rm(dir, { recursive: true, force: true });
  }
});
