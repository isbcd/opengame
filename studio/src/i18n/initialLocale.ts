import { matchStudioLocale } from '../../../packages/design-system/metadata.js';
import { isLocale, type Locale } from './manifest';

export const LOCALE_STORAGE_KEY = 'motion.studio.locale';

function browserLocale(): Locale | undefined {
  if (typeof navigator === 'undefined') return undefined;
  const preferred = navigator.languages?.length ? navigator.languages : [navigator.language];
  const match = matchStudioLocale(preferred);
  return isLocale(match) ? match : undefined;
}

export function resolveLocaleChoice(saved: string | null, cloud: boolean) {
  if (isLocale(saved)) return { locale: saved, explicit: true };
  const detected = browserLocale();
  const locale: Locale = detected ?? (cloud ? 'en' : 'zh-CN');
  return { locale, explicit: Boolean(detected) };
}

export function readInitialLocaleChoice(cloud: boolean): { locale: Locale; explicit: boolean } {
  let saved = null;
  try {
    saved = localStorage.getItem(LOCALE_STORAGE_KEY);
  } catch { /* Private browsing can deny storage. */ }
  return resolveLocaleChoice(saved, cloud);
}
