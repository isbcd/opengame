import { matchStudioLocale } from '../../../packages/design-system/metadata.js';
import { isLocale, type Locale } from './manifest';

export const LOCALE_STORAGE_KEY = 'motion.studio.locale';

export function browserLocale(): Locale | undefined {
  if (typeof navigator === 'undefined') return undefined;
  const preferred = navigator.languages?.length ? navigator.languages : [navigator.language];
  const match = matchStudioLocale(preferred);
  return isLocale(match) ? match : undefined;
}

export function readLocaleChoice(fallback: Locale = 'zh-CN'): { locale: Locale; explicit: boolean } {
  try {
    const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (isLocale(saved)) return { locale: saved, explicit: true };
  } catch { /* Private browsing can deny storage. */ }
  const detected = browserLocale();
  return { locale: detected ?? fallback, explicit: Boolean(detected) };
}

export function readLocale(): Locale {
  return readLocaleChoice().locale;
}
