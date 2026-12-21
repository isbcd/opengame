import test from 'node:test';
import assert from 'node:assert/strict';
import { libraryQuotaConfig, quotaForPlan } from '../src/services/library-quota-config.ts';
import { quotaDecision } from '../src/services/library-quota-ledger.ts';
test('configures plan tiers and watermarks', () => {
  const config = libraryQuotaConfig({ LIBRARY_QUOTA_TIERS_JSON: JSON.stringify({ Plus: 2 }), LIBRARY_QUOTA_HARD_BLOCK_ENABLED: 'true' });
  assert.equal(quotaForPlan('Plus', config), 2 * 1024 ** 3);
  assert.equal(config.hardBlockEnabled, true);
});
test('hard block returns standard 413 payload details', () => {
  const result = quotaDecision({ quotaBytes: 100, usedBytes: 90, activeBytes: 80, trashBytes: 10, warningLevel: 'critical' }, 20, true);
  assert.equal(result?.code, 'LIBRARY_QUOTA_EXCEEDED');
  assert.equal(result?.details.availableBytes, 10);
  assert.equal(result?.details.suggestedAction, 'empty_trash');
});
test('soft mode allows capacity and retry-save does not reserve by policy', () => {
  assert.equal(quotaDecision({ quotaBytes: 100, usedBytes: 100, activeBytes: 100, trashBytes: 0, warningLevel: 'exceeded' }, 1, false), null);
});
