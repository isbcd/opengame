import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serializeJob, serializeListedJob } from '../../src/entrypoints/media-job-response.ts';

const web = { entry: 'web', workspaceId: 'workspace', userId: 'local-id', appUserId: 'account-id' } as const;
const failure: Parameters<typeof serializeJob>[0] = {
  id: 'job', kind: 'media_generate', workspaceId: web.workspaceId, state: 'failed',
  errorCode: 'insufficient_balance', createdAt: new Date(0), updatedAt: new Date(1),
  inputPayload: { caller: 'external_client', accountId: web.appUserId, modality: 'video' },
  stage: 'failed', failureStage: 'generate', progress: 0, resultJson: null, errorMessage: null,
  projectId: null, requestId: null, idempotencyKey: null, requestHash: null, versionId: null,
  revision: null, workId: null, remoteId: null, remoteTerminal: false, savePending: false,
  workerId: null, claimToken: null, deadlineAt: null, startedAt: null, terminalAt: null, deletedAt: null,
};

test('Studio can identify its own fast external failures without disclosing the actor', () => {
  const job = serializeListedJob(failure, web);
  assert.partialDeepStrictEqual(job, { jobId: failure.id, state: 'failed', errorCode: 'insufficient_balance', ownExternalMcpJob: true });
  assert.deepEqual(Object.keys(job).sort(), [...Object.keys(serializeJob(failure)), 'ownExternalMcpJob'].sort());
  assert.ok(!JSON.stringify(job).includes(web.appUserId));
  assert.equal(serializeListedJob(failure, { ...web, appUserId: web.userId }).ownExternalMcpJob, false);
  assert.equal(serializeListedJob(failure, { ...web, workspaceId: 'different' }).ownExternalMcpJob, false);
  const legacy = { ...failure, inputPayload: { caller: 'external_client' } };
  assert.equal(serializeListedJob(legacy, web).ownExternalMcpJob, false);
  const local = { ...failure, inputPayload: { caller: 'external_client', accountId: web.userId } };
  assert.equal(serializeListedJob(local, { ...web, appUserId: null }).ownExternalMcpJob, true);
});

test('MCP and non-external list entries retain their existing job shape', () => {
  assert.deepEqual(Object.keys(serializeListedJob(failure, { ...web, entry: 'mcp' })), Object.keys(serializeJob(failure)));
  for (const caller of ['own_agent', 'user', undefined]) {
    const row = { ...failure, inputPayload: { ...failure.inputPayload, caller } };
    assert.deepEqual(Object.keys(serializeListedJob(row, web)), Object.keys(serializeJob(row)));
  }
});
