export type BillingUnavailablePolicy = 'fail_open' | 'fail_closed';
export type LibraryQuotaTier = { name: string; quotaBytes: number };
const GiB = 1024 ** 3;
const defaults = { Free: 1, Plus: 5, Pro: 20, Max: 100, Enterprise: 500 };
export function libraryQuotaConfig(env: Record<string, string | undefined> = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}) {
  let tiers = Object.entries(defaults).map(([name, gib]) => ({ name, quotaBytes: gib * GiB }));
  try { if (env.LIBRARY_QUOTA_TIERS_JSON) tiers = Object.entries(JSON.parse(env.LIBRARY_QUOTA_TIERS_JSON)).map(([name, value]) => ({ name, quotaBytes: Number(value) * GiB })); } catch { /* fail-open: retain safe defaults */ }
  return { tiers, warningRatio: Number(env.LIBRARY_QUOTA_WARNING_RATIO ?? 0.8), criticalRatio: Number(env.LIBRARY_QUOTA_CRITICAL_RATIO ?? 0.95), hardBlockEnabled: env.LIBRARY_QUOTA_HARD_BLOCK_ENABLED === 'true', billingUnavailablePolicy: (env.LIBRARY_QUOTA_BILLING_UNAVAILABLE_POLICY ?? 'fail_open') as BillingUnavailablePolicy };
}
export function quotaForPlan(plan: string | null | undefined, config = libraryQuotaConfig()) { return config.tiers.find((tier) => tier.name.toLowerCase() === (plan ?? 'Free').toLowerCase())?.quotaBytes ?? config.tiers[0].quotaBytes; }
