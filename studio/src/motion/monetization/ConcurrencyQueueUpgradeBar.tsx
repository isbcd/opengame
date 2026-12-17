import { Button } from 'open-design-ui/button';
import { useMemo } from 'react';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { useAccountSummary } from '../AccountSettings';
import { readAccountPlan } from '../entitlementAttribution';
import { peekCachedGateway } from '../gatewayClient';
import { openConcurrencyGate, type MonetizationGateRequest } from './monetizationGateBus';
import './monetizationGate.css';

export interface ConcurrencyQueueJobLike {
  readonly state: string;
  readonly stage?: string;
  readonly phase?: string;
  readonly queueReason?: 'concurrency_limit' | 'server_busy';
  readonly concurrencyLimit?: number;
  readonly provider?: string | null;
}

export interface ConcurrencyQueueBannerState {
  readonly activeCount: number;
  readonly queuedCount: number;
  readonly limitCount: number;
  readonly canUpgrade: boolean;
}

const TOP_CONCURRENCY_PLANS = new Set<string>([
  'pro',
  'max',
  'ultra',
  'enterprise',
  'team_pro',
  'team_max',
  'team_ultra',
  'team_enterprise',
]);

export function resolvePlanConcurrencySlotCap(plan: string | null | undefined): number {
  const normalized = (plan ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'free' || normalized === 'team_basic') return 3;
  if (normalized === 'go' || normalized === 'team_go') return 10;
  if (normalized === 'plus' || normalized === 'team_plus') return 20;
  if (normalized === 'ultra' || normalized === 'team_ultra' || normalized === 'enterprise' || normalized === 'team_enterprise') {
    return 100;
  }
  return 30;
}

export function isPlanConcurrencyUpgradeable(plan: string | null | undefined): boolean {
  const normalized = (plan ?? '').trim().toLowerCase();
  if (!normalized) return true;
  return !TOP_CONCURRENCY_PLANS.has(normalized);
}

/**
 * Pure detector for when active + queued media jobs are waiting on the account's plan
 * concurrency limit (e.g. 9 videos fired in 1 turn where 3–4 run and 5–6 queue).
 * Returns `null` when nothing is queued or when queueing is caused purely by an upstream 503 outage.
 */
export function resolveConcurrencyQueueBannerState(
  jobs: readonly ConcurrencyQueueJobLike[],
  plan: string | null | undefined,
): ConcurrencyQueueBannerState | null {
  const openDesignJobs = jobs.filter(
    job => !job.provider || job.provider === 'account' || job.provider === 'opendesign' || job.provider === 'opendesign_gateway' || job.provider === 'amr_media',
  );
  const queuedJobs = openDesignJobs.filter(job => job.state === 'queued');
  if (queuedJobs.length === 0) return null;

  const runningJobs = openDesignJobs.filter(job => job.state === 'running');
  const explicitConcurrencyQueued = queuedJobs.some(
    job => job.queueReason === 'concurrency_limit' || job.stage === 'queued_concurrency' || job.phase === 'queued_concurrency',
  );
  const allExplicitServerBusy = queuedJobs.every(job => job.queueReason === 'server_busy');
  if (allExplicitServerBusy && !explicitConcurrencyQueued) {
    return null;
  }

  const reportedLimit = openDesignJobs.find(
    job => typeof job.concurrencyLimit === 'number' && Number.isFinite(job.concurrencyLimit) && job.concurrencyLimit >= 1,
  )?.concurrencyLimit;
  const limitCount = reportedLimit ? Math.floor(reportedLimit) : resolvePlanConcurrencySlotCap(plan);
  const slotSaturated = runningJobs.length >= limitCount;

  if (!explicitConcurrencyQueued && !slotSaturated) {
    return null;
  }

  return {
    activeCount: runningJobs.length,
    queuedCount: queuedJobs.length,
    limitCount,
    canUpgrade: isPlanConcurrencyUpgradeable(plan),
  };
}

export interface ConcurrencyQueueUpgradeBarProps {
  readonly jobs: readonly ConcurrencyQueueJobLike[];
  readonly pageName?: MonetizationGateRequest['pageName'];
  readonly studioId?: string;
  /** Optional explicit plan override for deterministic tests / previews. */
  readonly planOverride?: string | null;
}

export function ConcurrencyQueueUpgradeBar({
  jobs,
  pageName = 'creative_studio',
  studioId,
  planOverride,
}: ConcurrencyQueueUpgradeBarProps) {
  const { t } = useI18n();
  const { account } = useAccountSummary({ eager: false });
  const effectivePlan = useMemo(() => {
    if (planOverride !== undefined) return planOverride;
    const accountPlan = readAccountPlan(account);
    if (accountPlan) return accountPlan;
    return peekCachedGateway()?.status.providers.find(provider => provider.id === 'account')?.plan ?? 'free';
  }, [account, planOverride]);

  const banner = useMemo(
    () => resolveConcurrencyQueueBannerState(jobs, effectivePlan),
    [jobs, effectivePlan],
  );

  if (!banner || !banner.canUpgrade) return null;

  const summaryText = banner.activeCount > 0
    ? t('{active} running · {queued} queued on current plan', {
        active: banner.activeCount,
        queued: banner.queuedCount,
      })
    : t('{queued} queued for an available plan slot', {
        queued: banner.queuedCount,
      });

  function handleUpgrade() {
    if (!banner) return;
    openConcurrencyGate({
      reason: 'concurrency_limit',
      pageName,
      ...(studioId ? { studioId } : {}),
      activeCount: Math.max(banner.activeCount, banner.limitCount),
      limitCount: banner.limitCount,
      hookId: 'concurrency_gate_upgrade',
    });
  }

  return (
    <div
      className="om-concurrency-queue-bar"
      role="status"
      aria-live="polite"
      data-testid="concurrency-queue-upgrade-bar"
    >
      <div className="om-concurrency-queue-bar__main">
        <span className="om-concurrency-queue-bar__icon" aria-hidden="true">
          <RemixIcon name="stack-line" size={14} />
        </span>
        <span className="om-concurrency-queue-bar__text">{summaryText}</span>
      </div>
      <Button
        variant="plain"
        className="om-concurrency-queue-bar__cta"
        data-testid="concurrency-queue-upgrade-cta"
        onClick={handleUpgrade}
      >
        <RemixIcon name="flashlight-line" size={13} />
        <span>{t('Upgrade for parallel speed')}</span>
      </Button>
    </div>
  );
}
