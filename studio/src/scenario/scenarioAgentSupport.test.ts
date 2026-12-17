import { describe, expect, it, vi } from 'vitest';
import type { IntegrationInfo } from '../../../shared/integration';
import { scenarioAgentBlocker, prepareScenarioAgentRun } from './scenarioAgentSupport';
import type { ScenarioRun } from '../../../shared/scenario-runs';
import { localScenarioAgentCapability } from '../../../shared/scenario-agent';
const local: IntegrationInfo = {
  name: 'OpenMotion', version: 'test', previewUrl: 'http://localhost', dataDirectory: '/fixture',
  transport: { type: 'stdio', command: 'node', args: [], env: {} },
  tools: [{ name: 'openmotion_assets_use', description: 'Scenario workflow operations' }],
};
describe('workflow Agent capability preflight', () => {
  it('blocks unknown connections and missing workflow tool declarations', () => {
    expect(scenarioAgentBlocker(null)).toMatch(/could not be verified/);
    expect(scenarioAgentBlocker({ ...local, tools: [] })).toMatch(/blocked/);
  });
  it('blocks hosted and kernel surfaces even if they advertise a media tool with the same name', () => {
    expect(scenarioAgentBlocker({ ...local, deployment: { type: 'cloud' } })).toMatch(/blocked/);
    expect(scenarioAgentBlocker({ ...local, mcpProfile: 'phase1-cloud' })).toMatch(/blocked/);
    expect(scenarioAgentBlocker({ ...local, kernelMode: 'v2' })).toMatch(/blocked/);
    expect(scenarioAgentBlocker({ ...local, mcpProfile: 'opendesign' })).toMatch(/blocked/);
  });
  it('retains the local legacy workflow path for actual read/write validation', () => {
    expect(scenarioAgentBlocker(local)).toBeNull();
  });
  it('permits an explicitly advertised local task adapter while cloud remains blocked', () => {
    const supported = { ...local, tools: [], kernelMode: 'v2' as const, mcpProfile: 'opendesign' as const, localScenarioAgent: localScenarioAgentCapability };
    expect(scenarioAgentBlocker(supported)).toBeNull();
    expect(scenarioAgentBlocker({ ...supported, deployment: { type: 'cloud' } })).toMatch(/blocked/);
    expect(scenarioAgentBlocker({ ...supported, localScenarioAgent: undefined })).toMatch(/blocked/);
  });
});

describe('workflow handoff readback', () => {
  const saved = { id: 'run-a', scenarioId: 'black-friday', revision: 1 } as ScenarioRun;
  it('passes the latest saved revision, never the stale local run', async () => {
    const latest = { ...saved, revision: 3 };
    const read = vi.fn(async () => ({ run: latest }));
    expect(await prepareScenarioAgentRun(local, 'black-friday', async () => saved, read)).toBe(latest);
    expect(read).toHaveBeenCalledWith('run-a');
  });
  it('does not create or read a run when the tool surface is blocked', async () => {
    const ensure = vi.fn();
    const read = vi.fn();
    await expect(prepareScenarioAgentRun(null, 'black-friday', ensure, read)).rejects.toThrow(/verified/);
    expect(ensure).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
  it('propagates creation and read failures without falling back to a stale run', async () => {
    const read = vi.fn(async () => { throw new Error('read blocked'); });
    await expect(prepareScenarioAgentRun(local, 'black-friday', async () => { throw new Error('create blocked'); }, read)).rejects.toThrow('create blocked');
    expect(read).not.toHaveBeenCalled();
    await expect(prepareScenarioAgentRun(local, 'black-friday', async () => saved, read)).rejects.toThrow('read blocked');
  });
  it('rejects a different run or workflow returned by readback', async () => {
    for (const run of [{ ...saved, id: 'run-b' }, { ...saved, scenarioId: 'ai-influencer' as const }]) {
      await expect(prepareScenarioAgentRun(local, 'black-friday', async () => saved, async () => ({ run }))).rejects.toThrow(/mismatch/);
    }
  });
});
