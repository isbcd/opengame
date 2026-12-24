import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHarness } from './html-community.fixture.ts';

const author = { userId: 'user-free-1', signedIn: true, plan: 'free', displayName: 'Creator', handle: 'creator' };
const bundle = {
  title: 'Orbit', description: 'Explore planets and moons in an interactive sky chart.',
  htmlContent: '<!doctype html><html><head><title>Orbit</title></head><body><main>Orbit</main></body></html>',
};
async function setup(t: TestContext, autoApproveEnabled = false) {
  const h = await createHarness({ autoApproveEnabled });
  t.after(h.cleanup);
  const { submission } = await h.service.uploadAndDeploy(author, bundle);
  const review = (decision: 'approved' | 'rejected') => h.service.moderateSubmission({
    providedToken: h.adminToken, actorId: 'reviewer', itemId: submission.id, decision,
  });
  return { ...h, submission, review, current: async () => (await h.store.getSubmission(submission.id))! };
}

for (const action of ['withdraw', 'replace', 'settings']) {
  test('a moderation decision applies to the version before ' + action, async t => {
    const h = await setup(t);
    const id = h.submission.id;
    const save = h.store.upsertSubmission.bind(h.store);
    h.store.upsertSubmission = async (item, actor) => {
      if (actor === 'moderator') {
        if (action === 'withdraw') await h.service.withdrawSubmission(author, id);
        if (action === 'replace') await h.service.uploadAndDeploy(author, {
          ...bundle, submissionId: id, htmlContent: bundle.htmlContent.replaceAll('Orbit', 'Planet'),
        });
        if (action === 'settings') await h.service.updateSubmissionSettings(author, id, { showShareShell: true });
      }
      return save(item, actor);
    };
    await assert.rejects(h.review('approved'), { status: 409, code: 'SUBMISSION_CHANGED' });
    const current = await h.current();
    assert.equal(current.visibility, action === 'withdraw' ? 'unlisted' : 'public');
    if (action === 'replace') assert.notEqual(current.snapshotRevision, h.submission.snapshotRevision);
    if (action === 'settings') assert.equal(current.showShareShell, true);
    assert.deepEqual(await h.store.listPublicSubmissions(), []);
  });
}

test('a settings save respects a concurrent review decision', async t => {
  const h = await setup(t);
  const lock = h.store.withUserLock.bind(h.store);
  h.store.withUserLock = (uid, fn) => lock(uid, scoped => fn({
    ...scoped,
    async upsertSubmission(item, actor) {
      await h.review('rejected');
      return scoped.upsertSubmission(item, actor);
    },
  }));
  await assert.rejects(h.service.updateSubmissionSettings(author, h.submission.id, { showShareShell: true }),
    { status: 409, code: 'SUBMISSION_CHANGED' });
  const current = await h.current();
  assert.equal(current.moderationStatus, 'rejected');
  assert.equal(current.showShareShell, false);
});
