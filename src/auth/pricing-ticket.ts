import { LOCALIZED_PRICING_PREFIXES } from '../../shared/pricing-locales.ts';

const PUBLIC_PRICING_TARGET_PREFIXES = ['/pricing', '/plans', ...LOCALIZED_PRICING_PREFIXES] as const;

export function isPublicPricingTargetPath(targetPath: string): boolean {
  const parsed = URL.parse(targetPath, 'https://example.invalid');
  if (!parsed) return false;
  const normalized = parsed.pathname.replace(/\/+$/, '') || '/';
  return PUBLIC_PRICING_TARGET_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

const AMR_TARGET_PATH_LIMIT = 1024;

export function localizedPricingPrefix(pathname: string): string | undefined {
  return LOCALIZED_PRICING_PREFIXES.find((path) =>
    pathname === path || pathname.startsWith(path + '/'));
}

export function normalizePricingTicket(target: URL, prefix: string): void {
  // Dashboard has no locale prefix. Direct Pricing tickets can retain Chinese.
  if (target.pathname !== '/dashboard') {
    if (prefix === '/zh/pricing') return;
    target.pathname = '/pricing' + target.pathname.slice(prefix.length);
  }
  const baseLength = target.pathname.length + target.search.length;
  target.searchParams.set('od_locale', prefix.split('/')[1]!);
  // Never trade attribution or binding for a hint. Leave existing overflows to AMR.
  if (baseLength <= AMR_TARGET_PATH_LIMIT && target.pathname.length + target.search.length > AMR_TARGET_PATH_LIMIT) {
    target.searchParams.delete('od_locale');
  }
}
