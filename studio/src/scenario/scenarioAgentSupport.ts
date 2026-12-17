import type { IntegrationInfo } from '../../../shared/integration';
import type { ScenarioRun } from '../../../shared/scenario-runs';

/** Only an explicit local turn adapter can add scenario operations to a Kernel task. */
export function scenarioAgentBlocker(info: IntegrationInfo | null): string | null {
  if (!info) return 'Workflow read/write availability could not be verified. Retry after the connection is ready.';
  if (info.deployment?.type === 'cloud' || info.mcpProfile === 'phase1-cloud') {
    return 'This Agent tool surface does not expose workflow read/write. Full-kit generation is blocked; use the step-by-step workflow or a connected Agent with scenario tools.';
  }
  const local = info.localScenarioAgent;
  if (local?.version === 1 && local.transport === 'local-super-agent' && local.tool === 'openmotion_assets_use'
    && ['get', 'add_pool', 'add_iteration', 'link_design', 'link_motion', 'export'].every(command => local.commands.some(item => item === command))) return null;
  if (info.kernelMode === 'v2' || info.mcpProfile === 'opendesign') return 'This Agent tool surface does not expose workflow read/write. Full-kit generation is blocked; use the step-by-step workflow or a connected Agent with scenario tools.';
  if (!info.tools.some(tool => tool.name === 'openmotion_assets_use' || tool.name === 'openmotion_assets')) {
    return 'The connected tool surface does not advertise workflow read/write. Full-kit generation is blocked.';
  }
  return null;
}

/** Read the exact saved run back before handing its current revision to an Agent. */
export async function prepareScenarioAgentRun(
  info: IntegrationInfo | null,
  scenarioId: string,
  ensureRun: () => Promise<ScenarioRun>,
  readRun: (id: string) => Promise<{ run: ScenarioRun }>,
): Promise<ScenarioRun> {
  const blocker = scenarioAgentBlocker(info);
  if (blocker) throw new Error(blocker);
  const saved = await ensureRun();
  const { run } = await readRun(saved.id);
  if (run.id !== saved.id || run.scenarioId !== scenarioId) throw new Error('Workflow association mismatch. Super Agent was not started.');
  return run;
}
