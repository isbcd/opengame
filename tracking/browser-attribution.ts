import { LANDING_ATTRIBUTION_KEYS, parseLandingAttribution, sanitizeLandingAttributionValue, type LandingAttribution } from './landing-attribution.ts';

const STORAGE_KEY = 'openmotion:tracking:landing_attribution';
let memory: LandingAttribution = {};

/**
 * Keep explicit landing parameters within this browser tab, across SPA navigation
 * and same-tab authentication redirects. A newer explicit value wins; an omitted
 * value does not erase the preceding one. Never collect arbitrary query fields.
 */
export function captureLandingAttribution(): LandingAttribution {
  if (typeof window === 'undefined' || !window.location) return {};
  const incoming = parseLandingAttribution(new URLSearchParams(window.location.search));
  let stored: LandingAttribution = {};
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    const record = raw ? JSON.parse(raw) : null;
    for (const key of LANDING_ATTRIBUTION_KEYS) {
      const value = sanitizeLandingAttributionValue(key, record?.[key]);
      if (value) stored[key] = value;
    }
  } catch {
    stored = memory;
  }
  const result = { ...stored, ...incoming };
  memory = result;
  if (LANDING_ATTRIBUTION_KEYS.some(key => incoming[key] !== undefined && incoming[key] !== stored[key])) {
    try { window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(result)); } catch { /* Keep in-memory attribution. */ }
  }
  return result;
}

export function appendLandingAttribution(
  params: URLSearchParams,
  attribution = captureLandingAttribution(),
): void {
  for (const key of LANDING_ATTRIBUTION_KEYS) {
    const value = sanitizeLandingAttributionValue(key, attribution[key]);
    if (value) params.set(key, value);
  }
}

export function currentTrackingContext(): string | undefined {
  return captureLandingAttribution().tracking_context;
}
