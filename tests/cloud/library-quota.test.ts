import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LIBRARY_QUOTA_SETTINGS,
  libraryQuotaSettingsFromConfig,
  quotaForPlan,
  type LibraryQuotaConfigInput,
} from '../../src/services/library-quota-config.ts';
import {
  createLibraryQuotaGuard,
  libraryQuotaExceededError,
  quotaDecision,
  warningLevelFor,
} from '../../src/services/library-quota-ledger.ts';
import { parseConfig } from '../../src/infra/config.ts';

const GIB = 1024 ** 3;

const baseConfig: LibraryQuotaConfigInput = {
  LIBRARY_QUOTA_HARD_BLOCK_ENABLED: false,
  LIBRARY_QUOTA_TIERS_GIB_JSON: undefined,
  LIBRARY_QUOTA_WORKSPACE_OVERRIDES_GIB_JSON: undefined,
  LIBRARY_QUOTA_WARNING_RATIO: 0.8,
  LIBRARY_QUOTA_CRITICAL_RATIO: 0.95,
  LIBRARY_QUOTA_BILLING_UNAVAILABLE_POLICY: 'fail_open',
  LIBRARY_QUOTA_RESERVATION_TTL_SEC: 1800,
  LIBRARY_QUOTA_GENERATION_ESTIMATE_IMAGE_MIB: 10,
  LIBRARY_QUOTA_GENERATION_ESTIMATE_VIDEO_MIB: 200,
  LIBRARY_QUOTA_GENERATION_ESTIMATE_AUDIO_MIB: 20,
};

test('default tiers follow the decided plan quotas', () => {
  const settings = libraryQuotaSettingsFromConfig(baseConfig);
  assert.equal(quotaForPlan('free', settings), 1 * GIB);
  assert.equal(quotaForPlan('Plus', settings), 5 * GIB);
  assert.equal(quotaForPlan('pro', settings), 20 * GIB);
  assert.equal(quotaForPlan('max', settings), 100 * GIB);
  assert.equal(quotaForPlan('enterprise', settings), 500 * GIB);
  assert.equal(quotaForPlan('go', settings), 1 * GIB);
  assert.equal(quotaForPlan('mystery', settings), 1 * GIB);
  assert.equal(settings.hardBlockEnabled, false);
  assert.equal(settings.warningRatio, 0.8);
  assert.equal(settings.criticalRatio, 0.95);
  assert.deepEqual(DEFAULT_LIBRARY_QUOTA_SETTINGS.tiers, settings.tiers);
});

test('tier overrides merge over defaults and ignore malformed JSON', () => {
  const merged = libraryQuotaSettingsFromConfig({ ...baseConfig, LIBRARY_QUOTA_TIERS_GIB_JSON: '{"Plus":2,"team":50}' });
  assert.equal(quotaForPlan('plus', merged), 2 * GIB);
  assert.equal(quotaForPlan('team', merged), 50 * GIB);
  assert.equal(quotaForPlan('pro', merged), 20 * GIB);
  const broken = libraryQuotaSettingsFromConfig({ ...baseConfig, LIBRARY_QUOTA_TIERS_GIB_JSON: '{nope' });
  assert.equal(quotaForPlan('plus', broken), 5 * GIB);
});

test('config registry exposes safe observe-only defaults', () => {
  const config = parseConfig({
    APP_PRODUCT: 'opengame',
    AUTH_MODE: 'dev',
    MODEL_GATEWAY_MODE: 'mock',
    DATABASE_URL: 'postgres://localhost/test',
    REDIS_URL: 'redis://localhost',
  } as NodeJS.ProcessEnv);
  assert.equal(config.LIBRARY_QUOTA_HARD_BLOCK_ENABLED, false);
  assert.equal(config.LIBRARY_QUOTA_WARNING_RATIO, 0.8);
  assert.equal(config.LIBRARY_QUOTA_CRITICAL_RATIO, 0.95);
  assert.equal(config.LIBRARY_QUOTA_BILLING_UNAVAILABLE_POLICY, 'fail_open');
});

test('warning levels use the 80/95/100 thresholds', () => {
  const settings = DEFAULT_LIBRARY_QUOTA_SETTINGS;
  assert.equal(warningLevelFor(0.79, settings), 'normal');
  assert.equal(warningLevelFor(0.8, settings), 'warning');
  assert.equal(warningLevelFor(0.95, settings), 'critical');
  assert.equal(warningLevelFor(1, settings), 'exceeded');
});

test('hard block returns the standard 413 payload and counts reservations', () => {
  const usage = { quotaBytes: 100, usedBytes: 80, activeBytes: 70, trashBytes: 10, reservedBytes: 10, warningLevel: 'warning' as const };
  assert.equal(quotaDecision(usage, 10, true), null);
  const exceeded = quotaDecision(usage, 11, true);
  assert.equal(exceeded?.availableBytes, 10);
  assert.equal(exceeded?.suggestedAction, 'empty_trash');
  const error = libraryQuotaExceededError(exceeded!);
  assert.equal(error.code, 'LIBRARY_QUOTA_EXCEEDED');
  assert.equal(error.status, 413);
  assert.equal(error.details?.requiredBytes, 11);
  assert.equal(quotaDecision({ ...usage, trashBytes: 0 }, 11, true)?.suggestedAction, 'upgrade');
});

test('observe-only mode never blocks', () => {
  const full = { quotaBytes: 100, usedBytes: 100, activeBytes: 100, trashBytes: 0, reservedBytes: 0, warningLevel: 'exceeded' as const };
  assert.equal(quotaDecision(full, 1, false), null);
});

const noDb = undefined as never;
const ctx = { workspaceId: 'w' } as never;
const billing = (plan: string) => ({ getBillingSummary: async () => ({ plan, mediaEntitlement: 'not-included' }) });

test('workspace overrides win over the plan tier', () => {
  const settings = libraryQuotaSettingsFromConfig({
    ...baseConfig,
    LIBRARY_QUOTA_WORKSPACE_OVERRIDES_GIB_JSON: '{"WS-1":7}',
  });
  assert.equal(quotaForPlan('free', settings, 'ws-1'), 7 * GIB);
  assert.equal(quotaForPlan('free', settings, 'ws-2'), 1 * GIB);
});

test('guard skips billing and database work while hard block is disabled', async () => {
  let billingCalls = 0;
  const guard = createLibraryQuotaGuard({
    db: noDb,
    gateway: {
      getBillingSummary: async () => {
        billingCalls += 1;
        return { plan: 'free', mediaEntitlement: 'not-included' };
      },
    },
  });
  await guard.assertCapacity(ctx, 1);
  await guard.assertGeneration(ctx, 'video');
  assert.equal(await guard.reserve(ctx, 'upload:x', 1), false);
  assert.equal(billingCalls, 0);
});

test('billing outage follows the configured fail-open / fail-closed policy and is logged', async () => {
  const failing = { getBillingSummary: async () => { throw new Error('billing down'); } };
  const warnings: string[] = [];
  const logger = { warn: (message: string) => void warnings.push(message) };
  const open = createLibraryQuotaGuard({ db: noDb, gateway: failing, logger });
  assert.equal(await open.resolvePlan(ctx), null);
  assert.equal(warnings.length, 1, 'an outage is never silent');
  const closed = createLibraryQuotaGuard({
    db: noDb,
    gateway: failing,
    config: { ...baseConfig, LIBRARY_QUOTA_BILLING_UNAVAILABLE_POLICY: 'fail_closed' },
  });
  assert.equal(await closed.resolvePlan(ctx), 'free');
  const unavailable = createLibraryQuotaGuard({
    db: noDb,
    gateway: { getBillingSummary: async () => ({ plan: 'unknown', mediaEntitlement: 'unknown', unavailable: true }) },
  });
  assert.equal(await unavailable.resolvePlan(ctx), null);
});

test('with hard block on, a billing outage fails open without touching the database', async () => {
  const guard = createLibraryQuotaGuard({
    db: noDb,
    gateway: { getBillingSummary: async () => { throw new Error('down'); } },
    config: { ...baseConfig, LIBRARY_QUOTA_HARD_BLOCK_ENABLED: true },
  });
  await guard.assertGeneration(ctx, 'image');
  assert.equal(await guard.reserve(ctx, 'upload:y', 1), false);
});

test('with hard block on, a known plan reaches the capacity check', async () => {
  const guard = createLibraryQuotaGuard({
    db: noDb,
    gateway: billing('plus'),
    config: { ...baseConfig, LIBRARY_QUOTA_HARD_BLOCK_ENABLED: true },
  });
  // The database stub is undefined, so reaching it proves enforcement ran for the resolved plan.
  await assert.rejects(guard.assertGeneration(ctx, 'image'), TypeError);
});
