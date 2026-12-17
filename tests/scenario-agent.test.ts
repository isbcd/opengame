import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSuperAgentHandoff } from '../shared/capability-hub.ts';
import { callScenarioAgentTool, scenarioAgentBinding, scenarioAgentTool } from '../shared/scenario-agent.ts';
import { scenarioConcisePrompt, findScenario } from '../shared/scenarios.ts';
import { draftSocialPosts } from '../shared/scenario-content.ts';
import { localScenarioAgentCapability } from '../shared/scenario-agent.ts';
import { SuperAgentConversations } from '../gateway/super-agent.ts';
import { ScenarioRuns } from '../gateway/scenario-runs.ts';
import { Phase1Service } from '../phase1.ts';
import { pluginRoot } from '../hyperframes.ts';
import { fixture } from './fixtures.ts';
import { resourceAttachmentKey } from '../shared/super-agent.ts';

const runId = '11111111-1111-4111-8111-111111111111';
const binding = { runId, scenarioId: 'black-friday' };
const handoff = (id = runId) => buildSuperAgentHandoff({ kind: 'workflow', id: 'black-friday', title: 'Test workflow', runId: id });
const chat = (id = runId) => ({ engine: 'codex', id: 'test-chat', state: 'running', messages: [{ role: 'user', text: 'Local test', attachments: handoff(id).attachments }], artifacts: [] });

test('workflow handoff persists the exact run and rejects ambiguous or legacy template-only association', () => {
  const messages = chat().messages;
  assert.equal(messages[0].attachments?.[0].runId, runId);
  assert.notEqual(resourceAttachmentKey(messages[0].attachments![0]), resourceAttachmentKey(handoff('22222222-2222-4222-8222-222222222222').attachments![0]));
  assert.deepEqual(scenarioAgentBinding(JSON.parse(JSON.stringify(messages))), binding);
  assert.equal(scenarioAgentBinding([{ role: 'user', attachments: [{ kind: 'workflow', id: 'black-friday', title: 'Old task' }] }]), null);
  assert.equal(scenarioAgentBinding([{ role: 'user', attachments: [...messages[0].attachments!, ...handoff('22222222-2222-4222-8222-222222222222').attachments!] }]), null);
  assert.equal(scenarioAgentBinding([{ role: 'assistant', attachments: messages[0].attachments }]), null);
});

test('bound task adapters reject cross-run, paid, destructive and stopped operations before any write', async () => {
  let calls = 0;
  const call = async () => { calls++; throw new Error('must not call'); };
  for (const command of ['generate', 'remove_pool', 'create', 'archive']) {
    await assert.rejects(callScenarioAgentTool(binding, { action: 'scenario', scenario: { command, runId } }, call), /WORKFLOW_SCOPE_MISMATCH/);
  }
  await assert.rejects(callScenarioAgentTool(binding, { action: 'scenario', scenario: { command: 'get', runId: 'another-run' } }, call), /SCOPE_MISMATCH/);
  await assert.rejects(callScenarioAgentTool(binding, { action: 'scenario', scenario: { command: 'get', runId } }, call, () => false), /TASK_STOPPED/);
  assert.equal(calls, 0);
  const schema = scenarioAgentTool(binding).inputSchema.properties.scenario.properties;
  assert.equal(schema.runId.const, runId);
  assert.ok('items' in schema && 'iteration' in schema && 'designProjectId' in schema);
  assert.ok(!schema.command.enum.includes('generate' as never));
});

test('failed readback is explicit after an applied write and never reports verified delivery', async () => {
  let reads = 0;
  await assert.rejects(callScenarioAgentTool(binding, { action: 'scenario', scenario: { command: 'update_brief', runId, expectedRevision: 1, requestId: 'stable' } }, async args => {
    if ((args.scenario as any).command === 'get' && ++reads > 1) throw new Error('read blocked');
    return { run: { id: runId, scenarioId: 'black-friday', revision: 1 } as any };
  }), (error: any) => error.applied === true && /WORKFLOW_READBACK_FAILED/.test(error.message));
});

test('read validation, missing locks and cancellation during preflight prevent mutations', async () => {
  const write = { action: 'scenario', scenario: { command: 'update_brief', runId, expectedRevision: 1, requestId: 'stable', brief: { idea: 'Manual' } } };
  let calls = 0;
  const readOnly = async () => { calls++; return { run: { id: runId, scenarioId: 'black-friday', revision: 1 } as any }; };
  await assert.rejects(callScenarioAgentTool(binding, { ...write, scenario: { command: 'update_brief', runId } }, readOnly), /WRITE_LOCK_REQUIRED/);
  assert.equal(calls, 1);
  let running = true;
  await assert.rejects(callScenarioAgentTool(binding, write, async () => { running = false; return readOnly(); }, () => running), /TASK_STOPPED/);
  assert.equal(calls, 2);
  await assert.rejects(callScenarioAgentTool(binding, write, async () => ({ run: { id: runId, scenarioId: 'another-workflow' } as any })), /ASSOCIATION_MISMATCH/);
});

test('local Codex and Claude advertise the adapter only for an attached saved run', () => fixture(async store => {
  const service = new SuperAgentConversations(store) as any;
  assert.ok(!service.buildDynamicTools().some((tool: any) => tool.name === 'openmotion_assets_use'));
  const tools = service.buildDynamicTools({ chat: chat() });
  const tool = tools.find((tool: any) => tool.name === 'openmotion_assets_use');
  assert.ok(tool);
  assert.equal(tool.inputSchema.properties.scenario.properties.runId.const, runId);
  const active = { chat: chat(), stopped: false, deleted: false };
  const mcp = await service.startClaudeMcpServer(active, {});
  try {
    const response = await fetch(mcp.url, { method: 'POST', headers: { authorization: `Bearer ${mcp.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    const body = await response.json() as any;
    assert.equal(response.status, 200);
    assert.equal(body.result.tools.find((tool: any) => tool.name === 'openmotion_assets_use').inputSchema.properties.scenario.properties.runId.const, runId);
  } finally { mcp.close(); }
}));

test('actual local Agent dispatcher reads, appends, links and exports through existing scenario storage without touching an old draft', () => fixture(async store => {
  const runs = new ScenarioRuns(store.directory, store);
  const old = (await runs.create({ scenarioId: 'black-friday', requestId: 'old-draft', brief: { productName: 'Keep old facts' } })).run;
  const fresh = (await runs.create({ scenarioId: 'black-friday', requestId: 'isolated-draft', brief: { productName: 'Manual test', idea: 'Manual benefit', tone: 'premium' } })).run;
  const phase1 = new Phase1Service(store, pluginRoot, { origin: () => 'http://localhost:4173', nativeUrl: () => undefined, openProject: async () => {}, mutation: async fn => fn(), cancel: async () => ({ id: 'none', state: 'cancelled' } as any) });
  const service = new SuperAgentConversations(store) as any;
  const active = { chat: chat(fresh.id), stopped: false, deleted: false };
  const runtime = { phase1: () => phase1 };
  const invoke = (command: string, args = {}) => service.executeToolCall(active, 'openmotion_assets_use', { action: 'scenario', scenario: { command, runId: fresh.id, ...args } }, 'test-call', runtime);
  let result = await invoke('get');
  assert.equal(result.run.id, fresh.id);
  const prompt = scenarioConcisePrompt(findScenario('black-friday')!, result.run, { integration: { localScenarioAgent: localScenarioAgentCapability } });
  assert.match(prompt, /opendesign_capability_run/);
  assert.match(prompt, /never call scenario command=generate/i);
  assert.match(prompt, /outputs:\[\{type:"brief", values\}/);
  assert.match(scenarioAgentTool(binding).description, /never pass top-level scenario\.text/i);
  const write = { requestId: 'write-brief', expectedRevision: result.run.revision, brief: { idea: 'Confirmed manual benefit' } };
  result = await invoke('update_brief', write);
  assert.equal(result.workflowReadbackVerified, true);
  assert.equal(result.run.brief.idea, 'Confirmed manual benefit');
  assert.equal((await invoke('update_brief', write)).run.revision, result.run.revision);
  await assert.rejects(invoke('update_brief', { ...write, requestId: 'stale-write', brief: { idea: 'Wrong revision' } }), /CONFLICT/);
  // Missing iteration or stray top-level scenario.text fails with actionable recovery hint
  await assert.rejects(
    invoke('add_iteration', { requestId: 'missing-iter-text', expectedRevision: result.run.revision, stepId: 'brief', text: 'wrong top-level field' }),
    /INVALID_ARGUMENT: arguments\.scenario\.iteration is required; pass iteration: \{ source: "agent", outputs: \[\{ type: "brief", values:/,
  );
  await assert.rejects(
    invoke('add_iteration', { requestId: 'bad-brief-text', expectedRevision: result.run.revision, stepId: 'brief', iteration: { source: 'agent' }, text: 'wrong top-level field' }),
    /INVALID_ARGUMENT: unknown arguments\.scenario\.text; for add_iteration pass stepId and iteration: \{ source: "agent", outputs: \[\{ type: "brief", values:/,
  );
  // Valid add_iteration brief payload saves iteration, syncs run.brief, marks brief step done, and verifies readback
  result = await invoke('add_iteration', {
    requestId: 'brief-iter-1',
    expectedRevision: result.run.revision,
    stepId: 'brief',
    iteration: {
      source: 'agent',
      outputs: [{ type: 'brief', values: { productName: 'Bioderma Lip Balm Duo', idea: 'Confirmed manual benefit' } }],
    },
  });
  assert.equal(result.workflowReadbackVerified, true);
  assert.equal(result.run.brief.productName, 'Bioderma Lip Balm Duo');
  assert.equal(result.run.brief.idea, 'Confirmed manual benefit');
  assert.equal(result.run.steps.brief.status, 'done');
  assert.equal(result.run.steps.brief.iterations.at(-1).outputs[0].type, 'brief');
  result = await invoke('create_page', { requestId: 'local-page', expectedRevision: result.run.revision, stepId: 'detail-page', mode: 'starter' });
  assert.ok(result.run.steps['detail-page'].links.designProjectId);
  assert.ok(result.run.pool.length > 0);
  const posts = draftSocialPosts(findScenario('black-friday')!, result.run.brief, ['x']);
  result = await invoke('add_iteration', { requestId: 'local-copy', expectedRevision: result.run.revision, stepId: 'social', iteration: { source: 'agent', outputs: [{ type: 'social', posts }] } });
  assert.equal(result.run.steps.social.iterations.at(-1).outputs[0].posts[0].text.includes('Confirmed manual benefit'), true);
  const page = result.run.pool[0];
  result = await invoke('add_pool', { requestId: 'save-pinned-page', expectedRevision: result.run.revision, stepId: 'detail-page', recordIteration: true, items: [{ ref: page.ref, label: page.label, source: 'agent' }] });
  assert.equal(result.workflowReadbackVerified, true);
  result = await invoke('export', { requestId: 'local-export', expectedRevision: result.run.revision });
  assert.equal(result.bundle.partial, true);
  assert.equal(result.bundle.issues.some((issue: any) => issue.stepId === 'sales-film' && issue.state === 'missing'), true);
  assert.deepEqual((await runs.get(old.id)).run, old);
  active.stopped = true;
  await assert.rejects(invoke('get'), /TASK_STOPPED/);
}));
