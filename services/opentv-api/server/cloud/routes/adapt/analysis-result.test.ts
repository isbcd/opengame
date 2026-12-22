import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { Pool } from 'pg';
import { execute, type Ticket } from './jobs.ts';
import { initial, mediaUrl, session } from './store.ts';

const actor = { workspaceId: 'ws', memberId: 'member', appUserId: 'user', writable: true, role: 'owner' as const };
const story = {
  modelUsed: 'reader', coverageMode: 'video', logline: 'The courier recognizes a missing friend.',
  viralFormula: { openingHook: 'A return address', coreConflict: 'A lie', turningPoint: 'A signature', pacingNote: 'Fast' },
  characters: Array.from({ length: 6 }, (_, i) => ({ id: 'c' + i, name: 'Actor ' + i })),
  relationships: Array.from({ length: 5 }, (_, i) => ({ from: 'c0', to: 'c' + (i + 1), relation: 'friend' })),
  beats: Array.from({ length: 14 }, (_, i) => ({ startSec: i * 14, endSec: (i + 1) * 14,
    visibleAction: 'Move ' + i, reaction: 'Response ' + i, keyLine: 'Line ' + i })),
  suggestions: [{ id: 'first', title: 'The courier' }],
};
const spoofed = { id: 'foreign', sourceTitle: 'Different title', sourceKind: 'story', aspectRatio: '9:16', createdAt: 'later' };

async function run(kind: 'adapt_analyze' | 'adapt_regenerate_suggestions', result: Record<string, unknown>) {
  const videoUrl = 'https://example.invalid/video.mp4';
  const doc = initial('source', { kind: 'direct_url', key: 'ref', videoUrl, title: 'Original film',
    aspectRatio: '16:9', sha: undefined, storyText: undefined });
  doc.runs.run = {};
  if (kind === 'adapt_regenerate_suggestions') {
    Object.assign(doc.analysis, story, { durationSec: 196.952, contactSheetUrl: mediaUrl('source', 'contact.jpg') });
    doc.media['contact.jpg'] = 'sheet';
  }
  let saved = JSON.stringify(doc);
  const query = async (sql: string, params: string[]) => {
    if (sql.includes('FROM tv_adapt_sources s JOIN')) {
      return { rows: [{ source_id: 'source', run_id: 'run', source_text: saved }] };
    }
    if (sql.includes('UPDATE tv_adapt_sources SET source_text')) {
      assert.deepEqual(params.slice(0, 2), ['ws', 'source']);
      saved = params[2];
    }
    return { rowCount: 1, rows: [{ amr_workspace_member_id: actor.memberId, amr_workspace_role: actor.role }] };
  };
  const db = { query, connect: async () => ({ query, release() {} }) } as unknown as Pool;
  const ticket: Ticket = { kind, jobId: 'job', analysisId: 'source', runId: 'run', workspaceId: 'ws',
    input: {}, sessionHash: 'session', ...(kind === 'adapt_analyze' && { ref: { videoUrl, sha: undefined } }) };
  await execute(db, ticket, {
    authorize: async () => actor,
    cast: async () => assert.fail('Unexpected cast generation'),
    media: async () => ({
      source: { blobSha256: 'film', contentType: 'video/mp4', sizeBytes: 20, duration: 196.952, hasAudio: true },
      'contact.jpg': { blobSha256: 'sheet', contentType: 'image/jpeg', sizeBytes: 10 },
    }),
    generate: async () => structuredClone(result),
  });
  const current = await session(db, 'ws', 'source', 'run');
  assert.ok(current);
  return { before: doc.analysis, after: current.detail.analysis };
}

it('persists the full plot, cast and relationships over empty defaults, keeping the source identity', async () => {
  const { before, after } = await run('adapt_analyze', { ...story, ...spoofed });
  for (const key of Object.keys(spoofed)) assert.equal(after[key], before[key], key);
  assert.deepEqual([after.characters, after.relationships, after.beats].map(items =>
    Array.isArray(items) ? items.length : undefined), [6, 5, 14]);
  for (const [key, value] of Object.entries(story)) assert.deepEqual(after[key], value, key);
  assert.equal(after.durationSec, 196.952);
  assert.equal(after.contactSheetUrl, mediaUrl('source', 'contact.jpg'));
  assert.equal((after.evidence as { audioSent: boolean }).audioSent, true);
});

it('regenerates only suggestions and model without overwriting the existing analysis', async () => {
  const changes = { modelUsed: 'writer', suggestions: [{ id: 'next', title: 'The witness' }] };
  const { before, after } = await run('adapt_regenerate_suggestions', {
    ...changes, ...spoofed, characters: [], beats: [], relationships: [], logline: 'Replacement', durationSec: 1,
  });
  assert.deepEqual(after, { ...before, ...changes });
});
