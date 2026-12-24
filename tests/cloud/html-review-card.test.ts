import assert from 'node:assert/strict';
import test from 'node:test';
import { createHarness } from './html-community.fixture.ts';
import { pendingCard, reviewSettings } from '../../src/services/html-community/review-card.ts';
import { seoVersion } from '../../src/services/html-community/seo-review.ts';

const author = { userId: 'creator', signedIn: true, plan: 'free', displayName: 'Creator', handle: 'creator' };
const bundle = {
  title: 'Orbit', description: 'Explore planets and moons in an interactive sky chart.',
  htmlContent: '<!doctype html><html><head><title>Orbit</title></head><body><main>Orbit<canvas></canvas></main></body></html>',
};

test('manual submissions enqueue the saved version without Feishu credentials', async t => {
  const h = await createHarness();
  t.after(h.cleanup);
  const jobs: unknown[] = [];
  h.store.enqueueReviewCard = async (...args) => { jobs.push(args); };
  assert.equal(reviewSettings({}), undefined);
  const { submission } = await h.service.uploadAndDeploy(author, bundle);
  const version = seoVersion(submission);
  assert.deepEqual(jobs, [[submission.id, version, false]]);
  const preview = 'https://preview.example.invalid/review';
  const content = JSON.stringify(pendingCard(submission, preview));
  for (const text of [submission.title, author.displayName, submission.category, version, preview, '通过', '拒绝', '下架']) {
    assert.ok(content.includes(text));
  }
  assert.ok(!content.includes(submission.shareUrl));
  await h.service.withdrawSubmission(author, submission.id);
  assert.equal(jobs.length, 1);
  const stale = await h.service.moderateReviewCard(h.store, {
    submissionId: submission.id, version, actorId: 'reviewer', decision: 'approved',
  });
  assert.equal(stale, null);
});

test('automatic approval skips review cards', async t => {
  const h = await createHarness({ autoApproveEnabled: true });
  t.after(h.cleanup);
  h.store.enqueueReviewCard = async () => { assert.fail('automatic approval enqueued a card'); };
  const { submission } = await h.service.uploadAndDeploy(author, bundle);
  assert.equal(submission.moderationStatus, 'approved');
});
