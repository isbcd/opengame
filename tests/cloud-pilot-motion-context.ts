import assert from 'node:assert/strict';
import { runPilotTurn } from '../gateway/cloud/pilot/run.ts';
import type { setup as setupPilot } from './cloud-pilot-send.test.ts';

export async function checkMotionExportContext(setup: typeof setupPilot) {
  for (const attached of [false, true]) {
    const { pilot, turn, deps } = setup({ session: {
      projects: [
        { studio: 'motion', projectId: 'motion-original', access: 'rw', addedAt: 1 },
        { studio: 'motion', projectId: 'motion-other', access: 'rw', addedAt: 2 },
      ],
    } });
    turn.chat.artifacts.push({
      id: 'export:old', kind: 'motion-export', projectId: 'motion-original',
      jobId: 'old', title: 'Old cut', createdAt: 1, updatedAt: 1,
    });
    turn.chat.activeArtifactId = 'export:old';
    turn.chat.messages.push({
      id: turn.turnUserMessageId, role: 'user', text: 'Edit this', createdAt: 3,
      attachments: attached ? [{ id: 'motion-other', kind: 'motion-project', title: 'Other' }] : [],
    });
    const outcome = await runPilotTurn(turn, { requestId: 'edit-motion', text: 'Edit this' }, deps);
    assert.equal(outcome.state, 'idle');
    const block = /<active_project[\s\S]*?<\/active_project>/.exec(pilot.sends[0].text)?.[0] ?? '';
    assert.ok(block.includes(attached ? 'motion-other' : 'motion-original'), block);
    assert.ok(!block.includes('export:old'));
  }
}
