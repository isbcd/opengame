import { useCallback } from 'react';
import { useI18n as useHostI18n } from '../../../../studio/src/i18n/I18n';
import { OPEN_DESIGN_MESSAGES } from './messages';
import type { Locale } from './types';

export type { Locale };

const SUPPORTED_LOCALES = new Set<string>(Object.keys(OPEN_DESIGN_MESSAGES));

function mapHostLocale(raw: string): Locale {
  if (SUPPORTED_LOCALES.has(raw)) return raw as Locale;
  const lower = raw.toLowerCase();
  if (lower === 'zh' || lower.startsWith('zh-cn') || lower.startsWith('zh-hans')) return 'zh-CN';
  if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk') || lower.startsWith('zh-hant')) return 'zh-TW';
  if (lower.startsWith('es')) return 'es-ES';
  if (lower.startsWith('pt')) return 'pt-BR';
  const short = lower.split('-')[0] ?? 'en';
  if (SUPPORTED_LOCALES.has(short)) return short as Locale;
  return 'en';
}

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_match, key: string) =>
    key in params ? String(params[key]) : `{${key}}`,
  );
}

export function useT() {
  const { locale: rawLocale } = useHostI18n();
  const locale = mapHostLocale(rawLocale);
  return useCallback(
    (key: string, params?: Record<string, string | number>) => {
      const table = OPEN_DESIGN_MESSAGES[locale] ?? OPEN_DESIGN_MESSAGES.en;
      const value = table[key] ?? OPEN_DESIGN_MESSAGES.en[key] ?? key;
      return interpolate(value, params);
    },
    [locale],
  );
}

export function useI18n() {
  const { locale: rawLocale } = useHostI18n();
  const locale = mapHostLocale(rawLocale);
  const t = useT();
  return { locale, t };
}
