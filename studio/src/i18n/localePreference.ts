import { getCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { readInitialLocaleChoice, resolveLocaleChoice } from './initialLocale';
import type { Locale } from './manifest';

export { LOCALE_STORAGE_KEY } from './initialLocale';

export function readLocaleChoice() {
  return readInitialLocaleChoice(getCachedCloudDisklessMode());
}

export function storageLocaleChoice(value: string | null) {
  return resolveLocaleChoice(value, getCachedCloudDisklessMode());
}

export function readLocale(): Locale {
  return readLocaleChoice().locale;
}
