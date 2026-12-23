import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { createCloudTracking } from '../../src/cloud-tracking.ts';
import { V2_ONETAP_EVENTS } from '../../tracking/v2/oneTap.ts';

it('accepts anonymous One Tap diagnostics with UA enrichment and rejects identity and unregistered fields', async () => {
  const sent: { event: string; properties: Record<string, unknown> }[] = [];
  const tracker = createCloudTracking('2.0.0', {
    APP_TRACKING_ENABLED: '1', APP_TRACKING_ENV: 'test', APP_TRACKING_TEST_RUN_ID: randomUUID(),
    APP_POSTHOG_TOKEN: 'phc_test_v2_token',
  }, {
    posthogFetch: async (_url, options) => {
      sent.push(...JSON.parse(String(options?.body)).batch);
      return Response.json({ status: 1 });
    },
  });
  const device_id = randomUUID();
  const visit_id = randomUUID();
  const attempt_id = randomUUID();
  const packet = (event_name: string, fields: Record<string, unknown>) => ({
    event_name, event_id: randomUUID(), device_id, visit_id, surface: 'cloud_web',
    properties: { attempt_id, ...fields },
  });
  const diagnostic = (extra = {}) => packet('onetap_credential_discarded', { cancel_reason: 'hidden', ...extra });
  const context = {
    host: 'localhost',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 Version/18.3 Mobile/15E148 Safari/604.1',
  };
  try {
    const events = [
      packet('onetap_prompt_attempt', { suppressed: false }),
      packet('onetap_prompt_observed', { outcome: 'displayed', reason: 'displayed' }),
      packet('onetap_credential_received', { select_by: 'user' }),
      diagnostic(),
      packet('onetap_login_success', { is_new_user: false, post_login_action: 'in_place' }),
      packet('onetap_login_failed', { error_code: 'network_timeout' }),
    ];
    assert.equal(tracker.acceptBrowserBatch({ events }, context), 6);
    assert.equal(tracker.acceptBrowserBatch([diagnostic()], { ...context, accountId: 'private-account' }), 0);
    assert.equal(tracker.acceptBrowserBatch([diagnostic()], { ...context, doNotTrack: true }), 0);
    for (const key of ['email', 'credential', 'account_id', 'plan_tier', 'ref', 'utm_source', 'challengeId', 'nonce']) {
      assert.equal(tracker.acceptBrowserBatch([diagnostic({ [key]: 'private' })], context), 0, key);
    }
    assert.equal(tracker.acceptBrowserBatch([diagnostic({ cancel_reason: 'arbitrary' })], context), 0);
    assert.equal(tracker.acceptBrowserBatch([diagnostic({ attempt_id: 'invalid' })], context), 0);
  } finally {
    await tracker.shutdown({ timeoutMs: 2000 });
  }
  assert.deepEqual(sent.map(item => item.event), V2_ONETAP_EVENTS);
  for (const { properties } of sent) {
    assert.equal(properties.attempt_id, attempt_id);
    assert.equal(properties.distinct_id, device_id);
    assert.equal(properties.account_id, null);
    assert.equal(properties.workspace_id, null);
    assert.equal(properties.device_type, 'mobile');
    assert.match(String(properties.browser), /safari/i);
    assert.match(String(properties.os), /ios/i);
  }
});
