import { scenarioToolArguments, type ScenarioRun } from './scenario-runs.ts';
import type { SuperAgentResourceAttachment } from './super-agent.ts';

export const scenarioAgentCommands = ['get', 'update_brief', 'update_step', 'add_iteration', 'add_pool', 'link_design', 'link_motion', 'create_page', 'embed_image', 'create_motion', 'sync', 'export'] as const;
export const localScenarioAgentCapability = { version: 1, transport: 'local-super-agent', tool: 'openmotion_assets_use', commands: scenarioAgentCommands } as const;
export type ScenarioAgentBinding = { runId: string; scenarioId: string };
const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/** A workflow template ID is not a saved run association. Never infer one from prose. */
export function scenarioAgentBinding(messages: { role: string; attachments?: SuperAgentResourceAttachment[] }[]): ScenarioAgentBinding | null {
  for (const message of [...messages].reverse()) {
    if (message.role !== 'user') continue;
    const workflows = message.attachments?.filter(item => item.kind === 'workflow');
    if (!workflows?.length) continue;
    if (workflows.length !== 1 || !uuid.test(workflows[0].runId ?? '')) return null;
    return { runId: workflows[0].runId!, scenarioId: workflows[0].id };
  }
  return null;
}

/** Narrow local turn adapter over the existing scenario API; never expose generation or deletion. */
export function scenarioAgentTool(binding: ScenarioAgentBinding) {
  return {
    name: 'openmotion_assets_use', title: 'Workflow draft read/write',
    description: `Read/write only workflow ${binding.scenarioId}, runId=${binding.runId}. Call action=scenario, scenario={command,runId}. First get the current brief, steps, pinned assets and revision. Writes require expectedRevision and stable requestId. Save brief patches with update_brief(brief={...}); record brief/script/social iterations with add_iteration(stepId, iteration={source:"agent", outputs:[{type:"brief", values}|{type:"script", text}|{type:"social", posts}]}) — never pass top-level scenario.text. Append verified asset versions with add_pool(recordIteration=true, stepId); link Design/Motion projects. Results are read back after writing. No paid generation or deletion here: use supported Kernel media tools only when authorized. Conversation completion does not establish kit completion.`,
    inputSchema: { type: 'object', additionalProperties: false, required: ['action', 'scenario'], properties: {
      action: { const: 'scenario' }, scenario: { ...scenarioToolArguments, required: ['command', 'runId'], properties: {
        ...scenarioToolArguments.properties, command: { enum: [...scenarioAgentCommands] }, runId: { type: 'string', const: binding.runId },
      }, oneOf: scenarioToolArguments.oneOf
        .filter(branch => scenarioAgentCommands.some(command => command === branch.properties.command.enum[0]))
        .map(branch => ({ ...branch, required: [...new Set([...branch.required, 'runId', ...(['get', 'sync'].includes(branch.properties.command.enum[0]) ? [] : ['expectedRevision', 'requestId'])])] })),
      },
    } },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  };
}

export async function callScenarioAgentTool(
  binding: ScenarioAgentBinding,
  raw: Record<string, unknown>,
  call: (args: Record<string, unknown>) => Promise<{ run: ScenarioRun; [key: string]: unknown }>,
  active: () => boolean = () => true,
) {
  const args = raw.scenario as Record<string, unknown> | undefined;
  if (raw.action !== 'scenario' || !args || Object.keys(raw).some(key => !['action', 'scenario'].includes(key))
    || args.runId !== binding.runId || !scenarioAgentCommands.includes(args.command as typeof scenarioAgentCommands[number])) {
    throw new Error('WORKFLOW_SCOPE_MISMATCH: Only the attached run and advertised non-paid commands are supported.');
  }
  const assertActive = () => { if (!active()) throw new Error('WORKFLOW_TASK_STOPPED: No further workflow operation was started.'); };
  const read = async () => {
    assertActive();
    const result = await call({ action: 'scenario', scenario: { command: 'get', runId: binding.runId } });
    if (result.run.id !== binding.runId || result.run.scenarioId !== binding.scenarioId) throw new Error('WORKFLOW_ASSOCIATION_MISMATCH: Saved run does not match the attached workflow.');
    return result;
  };
  const before = await read();
  if (args.command === 'get') return before;
  if (args.command !== 'sync' && (typeof args.requestId !== 'string' || !args.requestId.trim() || !Number.isInteger(args.expectedRevision))) {
    throw new Error('WORKFLOW_WRITE_LOCK_REQUIRED: Supply the latest expectedRevision and a stable requestId.');
  }
  assertActive();
  const result = await call(raw);
  let after;
  try { after = await read(); } catch (cause) {
    throw Object.assign(new Error('WORKFLOW_READBACK_FAILED: The operation returned, but its saved result could not be verified. Retry with the same requestId; do not claim delivery.', { cause }), { applied: true });
  }
  if (result.run && after.run.revision < result.run.revision) throw new Error('WORKFLOW_READBACK_STALE: Do not claim delivery.');
  return { ...result, run: after.run, workflowReadbackVerified: true };
}
