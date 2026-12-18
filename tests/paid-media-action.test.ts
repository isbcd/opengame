import assert from 'node:assert/strict';
import test from 'node:test';
import { getKernelTool } from '../shared/opendesign-kernel-tools.ts';
import { normalizeToolInput, phase1Tools } from '../shared/phase1-tools.ts';
import { publicToolName } from '../shared/public-names.mjs';
import { parseDryRunFlag } from '../shared/tool-input-error.ts';
import { paidMediaAction } from '../gateway/paid-media-action.ts';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function automationAction(kind: unknown, input: Record<string, unknown>): string | undefined {
  const command = typeof input.command === 'string' ? input.command.trim() : undefined;
  if (kind === 'scenario' && command === 'generate') return 'scenario';
  if (kind === 'transcript' && command === 'submit') return 'transcript';
  if (kind === 'batch' && (command === 'start' || command === 'retry_failed'
    || (command === 'create' && Boolean(input.autoStart)))) return 'batch';
  if (kind === 'trigger' && (command === 'fire'
    || (command === 'create' && input.enabled !== false)
    || (command === 'update' && input.enabled !== false
      && (input.enabled !== undefined || input.target !== undefined || input.intervalSeconds !== undefined)))) return 'trigger';
}

/** The classifier as merged in #1200, which compared the public tool names directly. */
function paidMediaActionAt1200(tool: string, rawArgs: Record<string, unknown>): string | undefined {
  const name = publicToolName(tool);
  const definition = getKernelTool(name) ?? phase1Tools.find(entry => entry.name === name);
  const args = normalizeToolInput(definition?.inputSchema, rawArgs);
  if (name === 'opendesign_capability_run'
    || (name === 'openmotion_capability_run' && (args.action === undefined || args.action === 'run'))) {
    return parseDryRunFlag(args.dryRun) ? undefined : 'capability';
  }
  if (name === 'openmotion_media_use' && args.action === 'generate') return 'generation';
  if (name === 'openmotion_assets_use' || name === 'openmotion_assets') {
    if (args.action === 'generate') return 'generation';
    if (typeof args.action === 'string') return automationAction(args.action, record(args[args.action]));
  }
  if (name === 'opendesign_automation') {
    return automationAction(args.kind, { ...record(args.params), command: args.command });
  }
  if (name === 'opendesign_studio_action' && args.studio === 'motion' && args.action === 'captions') {
    return automationAction('transcript', record(args.params));
  }
}

/** The result or the thrown error, so invalid input is compared too. */
function outcome(run: () => unknown): unknown {
  try {
    return { value: run() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

test('paid media classification is unchanged after moving product tool names to the public-name registry', () => {
  const tools = [
    'openmotion_capability_run', 'motion_capability_run', 'opendesign_capability_run',
    'openmotion_media_use', 'motion_media_use',
    'openmotion_assets_use', 'motion_assets_use', 'openmotion_assets', 'motion_assets',
    'openmotion_get_session', 'design_get_session', 'openmotion_render', 'motion_render',
    'opendesign_automation', 'opendesign_studio_action', 'opendesign_project_write',
    'openmotion_', 'motion_', 'openmotion', 'capability_run', 'media_use', 'assets', '',
  ];
  const argsList: Record<string, unknown>[] = [
    {},
    { action: 'run' }, { action: 'run', dryRun: true }, { action: 'run', dryRun: 'false' }, { action: 'list' },
    { action: 'generate' }, { action: 'generate', model: 'fixture:image', modality: 'image', prompt: 'x' },
    { action: 'scenario', scenario: { command: 'generate' } },
    { action: 'transcript', transcript: { command: 'submit' } },
    { action: 'batch', batch: { command: 'create', autoStart: true } },
    { action: 'batch', batch: { command: 'create' } },
    { action: 'trigger', trigger: { command: 'update', enabled: false } },
    { action: 'trigger', trigger: { command: 'update', target: 'x' } },
    { kind: 'trigger', command: 'fire', params: {} },
    { kind: 'batch', command: 'retry_failed' },
    { studio: 'motion', action: 'captions', params: { command: 'submit' } },
    { studio: 'design', action: 'captions', params: { command: 'submit' } },
  ];
  let compared = 0;
  for (const tool of tools) {
    for (const args of argsList) {
      assert.deepEqual(
        outcome(() => paidMediaAction(tool, args)),
        outcome(() => paidMediaActionAt1200(tool, args)),
        `${tool} ${JSON.stringify(args)}`,
      );
      compared += 1;
    }
  }
  assert.equal(compared, tools.length * argsList.length);
  // The product-named tools still classify as before.
  assert.equal(paidMediaAction('openmotion_capability_run', {}), 'capability');
  assert.equal(paidMediaAction('openmotion_media_use', { action: 'generate' }), 'generation');
  assert.equal(paidMediaAction('openmotion_assets', { action: 'generate' }), 'generation');
  assert.equal(paidMediaAction('motion_assets_use', { action: 'batch', batch: { command: 'start' } }), 'batch');
});
