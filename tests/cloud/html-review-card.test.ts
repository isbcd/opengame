import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createHarness } from './html-community.fixture.ts';
import { createCardSender, pendingCard, reviewSettings } from '../../src/services/html-community/review-card.ts';
import { seoVersion } from '../../src/services/html-community/seo-review.ts';
import { reviewerPreviewRoutes } from '../../src/routes/html-community/reviewer-preview.ts';
import { createFeishuReviewRoutes } from '../../src/routes/html-community/feishu-review.ts';
import { author, bundle, config, fakeFeishu, payload, settings, signed } from './html-review.fixture.ts';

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

test('callbacks require current authenticated ciphertext and the correct application context', async () => {
  const route = createFeishuReviewRoutes(config, async () => { assert.fail('unexpected moderation'); });
  const data = payload({ submissionId: 'item', version: 'a'.repeat(64) }, 'message', 'approved');
  const invalid = signed(data);
  invalid.headers['X-Lark-Signature'] = '0'.repeat(64);
  for (const req of [invalid, signed(data, { seconds: -600 }), signed(data, { seconds: 600 }),
    signed(data, { plaintext: true }), signed(data, { wrongKey: true }),
    signed({ ...data, header: { ...data.header, token: randomUUID() } }),
    signed({ ...data, header: { ...data.header, app_id: randomUUID() } }),
    signed({ ...data, event: { ...data.event, context: { ...data.event.context, open_chat_id: randomUUID() } } }),
    signed({ ...data, event: { ...data.event, action: { tag: 'button', value: { ...data.event.action.value, decision: 'featured' } } } }),
  ]) assert.equal((await route.request('/feishu', req)).status, 403);
  const challenge = randomUUID();
  const request = signed({ type: 'url_verification', challenge, token: settings.token });
  assert.deepEqual(await (await route.request('/feishu', request)).json(), { challenge });
  const disabled = createFeishuReviewRoutes({ ...config, FEISHU_HTML_REVIEW_OPEN_IDS: '' }, async () => 'invalid');
  assert.equal((await disabled.request('/feishu', request)).status, 404);
});

test('slow persistence returns a pending toast within the callback deadline', async () => {
  const route = createFeishuReviewRoutes(config, () => new Promise(() => {}));
  const request = signed(payload({ submissionId: 'item', version: 'a'.repeat(64) }, 'message', 'approved'));
  const start = performance.now();
  const response = await route.request('/feishu', request);
  assert.ok(performance.now() - start < 3000);
  assert.match(await response.text(), /处理中/);
});

test('a memory store and local sender bind review decisions to the current version', async t => {
  const previewOrigin = 'https://preview.example.org';
  const h = await createHarness({ reviewConfig: { previewOrigin, appOrigin: 'https://app.example.org', secret: randomUUID() } });
  t.after(h.cleanup);
  h.app.route('/html-review', reviewerPreviewRoutes(h.service, 0));
  const fake = await fakeFeishu(t);
  const send = createCardSender(settings, h.service.createReviewerPreviewUrl, fake.transport);
  const { submission } = await h.service.uploadAndDeploy(author, bundle);
  const target = { submissionId: submission.id, version: seoVersion(submission) };
  const job = { ...target, id: randomUUID(), lease: randomUUID(), screeningHint: null, status: 'sending', attempts: 1, nextAttemptAt: new Date(),
    messageId: null, result: null, uncertainSince: null };
  const sent = await send(job, submission);
  assert.equal(sent.status, 'sent');
  const link = new URL(JSON.parse(fake.requests[0].content).body.elements[2].behaviors[0].default_url);
  const open = () => h.app.request(link.origin + link.pathname + '/open', {
    headers: { authorization: 'Bearer ' + link.hash.slice(1) },
  });
  const exchange = await open();
  assert.equal(exchange.status, 200);
  const { prefix, entry } = await exchange.json();
  const file = await h.app.request(previewOrigin + prefix + entry, {
    headers: { cookie: exchange.headers.get('set-cookie')!.split(';')[0]! },
  });
  assert.equal(file.status, 200);
  assert.match(await file.text(), /Orbit/);
  assert.deepEqual(await h.store.listPublicSubmissions(), []);
  const log: string[] = [];
  h.store.appendModerationLog = async input => { log.push(input.actorId); };
  const results = await Promise.all(['reviewer-a', 'reviewer-b'].map(actorId =>
    h.service.moderateReviewCard(h.store, { ...target, actorId, decision: 'approved' })));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(log.length, 1);
  assert.equal(await h.service.moderateReviewCard(h.store, { ...target, actorId: 'reviewer-b', decision: 'taken_down' }), null);
  assert.equal((await open()).status, 403);
  assert.equal((await h.store.listPublicSubmissions())[0]?.id, submission.id);
  assert.deepEqual(await send(job, await h.store.getSubmission(submission.id)), { status: 'closed' });
  assert.equal(fake.requests.length, 1);
});
