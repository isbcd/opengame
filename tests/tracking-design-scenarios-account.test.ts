import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { designProjectsFor } from '../design-projects.ts';
import {
  clearCloudTrackingActorCacheForTests,
  installCloudTrackingBridgeHooks,
  runWithCloudTrackingActor,
} from '../gateway/cloud-tracking-context.ts';
import {
  resolveSuperAgentFeedbackDesignScenario,
  resolveSuperAgentTurnDesignScenario,
} from '../gateway/super-agent-design-scenario.ts';
import type {
  CloudBridgeWorkCreatedEvent,
  CloudBridgeWorkUsableEvent,
} from '../shared/cloud-tracking-bridge.ts';
import { createSignedInAccountIdResolver } from '../shared/tracking.ts';
import { validProperties } from '../tracking/core.ts';
import { omEvents } from '../tracking/events.ts';
import { createNodeTracking } from '../tracking/node.ts';
import { toolInputFields, toolResultFields } from '../tracking/tool-fields.ts';

test('signed-in amr_user_id attaches to Node PostHog events and clears on pendingLogin or sign-out', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'om-account-telemetry-'));
  try {
    const credentialsDir = path.join(tempDir, 'account', 'credentials');
    await mkdir(credentialsDir, { recursive: true });
    const configPath = path.join(credentialsDir, 'config.json');
    const resolveUserId = createSignedInAccountIdResolver(tempDir, {});

    assert.equal(resolveUserId(), undefined);

    const sentBatches: any[] = [];
    const nodeTracker = createNodeTracking({
      registry: omEvents,
      identity: { installation_id: randomUUID(), utm_source: null, created_at: new Date().toISOString() },
      host: 'https://us.i.posthog.com',
      token: ['phc', 'testtoken123456'].join('_'),
      appVersion: '2.0.0-test',
      env: 'test',
      testRunId: randomUUID(),
      entrypoint: 'worker',
      enabled: true,
      flushIntervalMs: 0,
      resolveEventIdentity: () => {
        const uid = resolveUserId();
        return uid ? { user_id: uid } : undefined;
      },
      fetch: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        sentBatches.push(...(parsed.batch ?? []));
        return new Response(JSON.stringify({ status: 1 }), { status: 200 });
      },
    });

    // Pending login must never leak unconfirmed user_id
    await writeFile(configPath, JSON.stringify({
      profiles: {
        prod: {
          controlKey: 'ck_1',
          controlKeyId: 'ckid_1',
          runtimeKey: 'rk_1',
          pendingLogin: true,
          user: { id: 'amr_pending_user' },
        },
      },
    }), 'utf8');
    nodeTracker.track('super_agent_turn_result', {
      runtime_kind: 'local-direct',
      engine: 'codex',
      permission_mode: 'auto',
      intent: 'website',
      design_scenario: 'prototype',
      outcome: 'completed',
      duration_ms: 1200,
      tool_call_count: 2,
      approval_count: 0,
      artifact_count: 1,
    });
    await nodeTracker.flush();
    assert.equal(sentBatches.length, 1);
    assert.equal('amr_user_id' in sentBatches[0].properties, false);
    assert.equal('user_id' in sentBatches[0].properties, false);
    assert.equal(sentBatches[0].properties.design_scenario, 'prototype');

    // Confirmed active sign-in attaches amr_user_id and user_id without PII
    await delay(15);
    await writeFile(configPath, JSON.stringify({
      profiles: {
        prod: {
          controlKey: 'ck_1',
          controlKeyId: 'ckid_1',
          runtimeKey: 'rk_1',
          pendingLogin: false,
          user: { id: 'usr_cloud_98765', email: 'private@example.com', name: 'Private Name' },
        },
      },
    }), 'utf8');
    nodeTracker.track('super_agent_turn_result', {
      runtime_kind: 'local-direct',
      engine: 'codex',
      permission_mode: 'auto',
      intent: 'image',
      design_scenario: 'image',
      outcome: 'completed',
      duration_ms: 800,
      tool_call_count: 1,
      approval_count: 0,
      artifact_count: 1,
    });
    await nodeTracker.flush();
    assert.equal(sentBatches.length, 2);
    assert.equal(sentBatches[1].properties.amr_user_id, 'usr_cloud_98765');
    assert.equal(sentBatches[1].properties.user_id, 'usr_cloud_98765');
    assert.equal(sentBatches[1].properties.design_scenario, 'image');
    assert.equal('email' in sentBatches[1].properties, false);

    // Sign-out immediately omits amr_user_id
    await rm(configPath, { force: true });
    nodeTracker.track('super_agent_turn_result', {
      runtime_kind: 'local-direct',
      engine: 'codex',
      permission_mode: 'auto',
      intent: 'slides',
      design_scenario: 'deck',
      outcome: 'completed',
      duration_ms: 950,
      tool_call_count: 2,
      approval_count: 0,
      artifact_count: 1,
    });
    await nodeTracker.flush();
    assert.equal(sentBatches.length, 3);
    assert.equal('amr_user_id' in sentBatches[2].properties, false);
    assert.equal(sentBatches[2].properties.design_scenario, 'deck');
    nodeTracker.close();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Design Studio tool & SuperAgent scenario extraction covers all 9 tasks and scopes mixed-mode chats per turn', async () => {
  const allScenarios = [
    'prototype', 'mobile-app', 'deck', 'document', 'poster', 'web-clone', 'live-artifact', 'webgl', 'image',
  ] as const;
  for (const sc of allScenarios) {
    assert.deepEqual(
      toolInputFields('openmotion_design_project', { action: 'create', scenario: sc }),
      { action: 'create', design_scenario: sc },
    );
    assert.deepEqual(
      toolInputFields('opendesign_project_write', { studio: 'design', action: 'create', params: { scenario: sc } }),
      { action: 'create', design_scenario: sc },
    );
    assert.deepEqual(
      toolResultFields('openmotion_design_edit', { action: 'write', projectId: 'p1' }, { project: { id: 'p1', scenario: sc } }),
      { design_scenario: sc },
    );
    assert.deepEqual(
      toolResultFields('opendesign_file_write', { studio: 'design', action: 'write', projectId: 'p1' }, { project: { id: 'p1', scenario: sc } }),
      { design_scenario: sc },
    );
  }
  assert.deepEqual(
    toolInputFields('openmotion_design_project', { action: 'create', scenario: 'unlisted-free-text' }),
    { action: 'create' },
  );
  assert.equal(
    validProperties(omEvents, 'super_agent_turn_result', {
      runtime_kind: 'local-direct',
      engine: 'codex',
      permission_mode: 'auto',
      outcome: 'completed',
      duration_ms: 100,
      tool_call_count: 0,
      approval_count: 0,
      artifact_count: 0,
      design_scenario: 'unlisted-scenario',
    }),
    false,
  );

  // Mixed chat regression: old design project MUST NOT leak into a later game turn or game feedback
  const mixedArtifacts = [
    { kind: 'design-project', projectId: 'd1', scenario: 'deck', createdAt: 1000 },
    { kind: 'game-project', projectId: 'g1', createdAt: 2000 },
  ];
  const mixedMessages = [
    { id: 'u1', role: 'user', text: '[Mode: Design Studio · Slide deck]\nCreate a pitch deck', createdAt: 900 },
    { id: 'a1', role: 'assistant', text: 'Done deck', createdAt: 1100 },
    { id: 'u2', role: 'user', text: '[Mode: Game]\nNow build a space shooter', createdAt: 1900 },
    { id: 'a2', role: 'assistant', text: 'Done game', createdAt: 2100 },
    { id: 'u3', role: 'user', text: '[Mode: Design Studio · Format: Image]\nGenerate a minimalist icon', createdAt: 3000 },
    { id: 'a3', role: 'assistant', text: 'Done image', createdAt: 3100 },
  ];

  assert.deepEqual(
    await resolveSuperAgentTurnDesignScenario({
      touchedDesignIds: [],
      artifacts: mixedArtifacts,
      messages: mixedMessages.slice(0, 4),
      turnUserMessageId: 'u2',
      safeIntent: 'game',
    }),
    {},
  );
  assert.deepEqual(
    await resolveSuperAgentTurnDesignScenario({
      touchedDesignIds: ['d1'],
      artifacts: mixedArtifacts.slice(0, 1),
      messages: mixedMessages.slice(0, 2),
      turnUserMessageId: 'u1',
      safeIntent: 'slides',
    }),
    { design_scenario: 'deck' },
  );
  assert.deepEqual(
    resolveSuperAgentFeedbackDesignScenario({
      rawTurnId: 'a1',
      messages: mixedMessages,
      artifacts: mixedArtifacts,
      inferredScene: 'slides',
      safeIntent: 'game',
    }),
    { design_scenario: 'deck' },
  );
  assert.deepEqual(
    resolveSuperAgentFeedbackDesignScenario({
      rawTurnId: 'a2',
      messages: mixedMessages,
      artifacts: mixedArtifacts,
      inferredScene: 'game',
      safeIntent: 'game',
    }),
    {},
  );
  assert.deepEqual(
    resolveSuperAgentFeedbackDesignScenario({
      rawTurnId: 'a3',
      messages: mixedMessages,
      artifacts: mixedArtifacts,
      inferredScene: 'image',
      safeIntent: 'image',
    }),
    { design_scenario: 'image' },
  );

  // End-to-end DesignProjectService create + duplicate threads workSubCategory to Cloud Tracking bridge
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'od-design-subcat-'));
  const createdEvents: CloudBridgeWorkCreatedEvent[] = [];
  const usableEvents: CloudBridgeWorkUsableEvent[] = [];
  try {
    installCloudTrackingBridgeHooks({
      onWorkCreated(_actor, ev) { createdEvents.push(ev); },
      onWorkUsableReached(_actor, ev) { usableEvents.push(ev); },
      async onTurnStarted() { return { isWorkUsableBeforeTurn: false }; },
      onTurnFinished() {},
      onFeedbackSubmitted() {},
    });
    const service = designProjectsFor(tempRoot);
    const actor = {
      accountId: 'acc-design-sub',
      externalWorkspaceId: 'ws-design-sub',
      workspaceType: 'personal' as const,
      caller: 'own_agent' as const,
      chatId: 'chat-design-sub',
    };
    const scenarios = [
      ['prototype', 'prototype', 'prototype'],
      ['mobile-app', 'prototype', 'mobile_app'],
      ['deck', 'ppt', 'deck'],
      ['document', 'design', 'document'],
      ['poster', 'design', 'poster_banner'],
      ['web-clone', 'website', 'web_clone'],
      ['live-artifact', 'prototype', 'live_artifact'],
      ['webgl', 'prototype', 'webgl'],
    ] as const;

    for (const [scenario, expectedWorkType, expectedSubCategory] of scenarios) {
      const created = await runWithCloudTrackingActor(actor, tempRoot, () =>
        service.create({ requestId: randomUUID(), scenario, title: `Test ${scenario}` }),
      );
      const ev = createdEvents.find(item => item.workId === created.id);
      assert.ok(ev, `expected onWorkCreated for ${scenario}`);
      assert.equal(ev.workType, expectedWorkType);
      assert.equal(ev.workSubCategory, expectedSubCategory);
    }

    const duplicated = await runWithCloudTrackingActor(actor, tempRoot, () =>
      service.duplicate(createdEvents[1]!.workId, { requestId: randomUUID(), title: 'Mobile Copy' }),
    );
    const dupEv = createdEvents.find(item => item.workId === duplicated.id);
    assert.ok(dupEv, 'expected onWorkCreated for duplicate');
    assert.equal(dupEv.createMode, 'remix');
    assert.equal(dupEv.workSubCategory, 'mobile_app');
    assert.equal(usableEvents.length, 0);
  } finally {
    installCloudTrackingBridgeHooks(null);
    clearCloudTrackingActorCacheForTests();
    await rm(tempRoot, { recursive: true, force: true });
  }
});
