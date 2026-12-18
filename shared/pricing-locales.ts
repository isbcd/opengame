export const LANDING_PRICING_LOCALES = [
  'zh',
  'ja',
  'ko',
  'de',
  'fr',
  'ru',
  'es',
  'pt-br',
  'it',
  'tr',
] as const;

const LANDING_PRICING_LOCALE_SET = new Set<string>(LANDING_PRICING_LOCALES);

export const LOCALIZED_PRICING_PREFIXES = LANDING_PRICING_LOCALES.map(
  (locale) => `/${locale}/pricing`,
);

export function pricingLocalePrefix(locale: string | undefined): string {
  const norm = (locale ?? '').trim().toLowerCase();
  if (!norm || norm === 'en' || norm.startsWith('en-')) return '';
  if (norm.startsWith('zh')) return '/zh';
  if (norm === 'pt-br' || norm.startsWith('pt')) return '/pt-br';
  const base = norm.split('-')[0];
  return LANDING_PRICING_LOCALE_SET.has(base) ? `/${base}` : '';
}
