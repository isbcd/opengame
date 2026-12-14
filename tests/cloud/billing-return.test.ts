import assert from 'node:assert/strict';
import test from 'node:test';
import { billingReturnTo } from '../../src/auth/billing-return.ts';

const origin = 'https://studio.example:9443';
const fallback = origin + '/settings/subscription?billingReturn=1';

test('builds a bounded HTTPS business URL from deployment configuration and inert route state', () => {
  assert.equal(billingReturnTo(origin, undefined), undefined);
  for (const invalid of ['http://localhost', 'https://user@studio.example', 'https://studio.example/path', 'https://studio.example?x']) {
    assert.equal(billingReturnTo(invalid, '/game'), undefined);
  }
  for (const path of ['//other.example', 'https://other.example', '/api', '/auth/login', '/settings/oidc-callback',
    '/agent/auth.v1', '/game/../login', '/game/%2fapi', '/game/%252fauth', '/editor/\\other', '/unknown', '/assets/abc\n']) {
    assert.equal(billingReturnTo(origin, path), fallback, path);
  }
  assert.equal(billingReturnTo(origin + '/', '/game?game=g-1&task=t2&access_token=x&session=x&next=x&code=x&view=login&tab=%2F%2Fx#fragment'),
    origin + '/game?game=g-1&task=t2&billingReturn=1');
  assert.equal(billingReturnTo(origin, '/agent/abc?mode=game&chat=a&chat=b&callback=x&billingReturn=success'),
    origin + '/agent/abc?mode=game&billingReturn=1');
  assert.equal(billingReturnTo(origin, '/editor/p-1'), origin + '/editor/p-1?billingReturn=1');
  assert.equal(billingReturnTo(origin, '/models/fal:fal-ai/suno/v4'), origin + '/models/fal:fal-ai/suno/v4?billingReturn=1');
  assert.equal(billingReturnTo(origin, '/zh-CN/models/nano-banana-3'), origin + '/model-hub/nano-banana-3?billingReturn=1');
  assert.equal(billingReturnTo(origin, '/plugins'), fallback);
  const long = 'a'.repeat(128);
  assert.equal(billingReturnTo(origin, '/game?game=' + long + '&project=' + long + '&chat=' + long + '&mode=' + long), fallback);
});
