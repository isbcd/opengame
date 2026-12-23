import { LOCALIZED_PRICING_PREFIXES } from '../../../shared/pricing-locales';
import { isTrackingV2OptedOut } from './trackingV2';

export const CLICK_ID_KEYS = ['gclid', 'gbraid', 'wbraid', 'twclid', 'fbclid'] as const;

function placementAdsDenied(cookies: string): boolean {
  if (isTrackingV2OptedOut()) return true;
  for (const cookie of cookies.split(';')) {
    const value = cookie.trim();
    if (/^(?:od_ads_opt_out=1|od_ads_consent=(?:denied|0|false))$/i.test(value)) return true;
    if (!value.startsWith('od_consent=')) continue;
    try {
      const consent = JSON.parse(decodeURIComponent(value.slice('od_consent='.length)));
      if (!consent || typeof consent !== 'object' || Array.isArray(consent)) return true;
      if ([consent.ad_user_data, consent.ads, consent.marketing].some(flag => flag === false || flag === 'denied')) return true;
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof URIError) return true;
      throw error;
    }
  }
  return false;
}

export function isPlacementHost(target: URL, base: URL): boolean {
  return target.origin === base.origin || /(^|\.)open-design\.ai$/i.test(target.hostname);
}

function isPlacementPricingLink(target: URL, base: URL): boolean {
  const hosted = target.origin === base.origin && target.pathname === '/auth/upgrade-handoff';
  if (!isPlacementHost(target, base)) return false;
  const path = hosted ? target.searchParams.get('targetPath') : target.pathname;
  const root = path?.replace(/\/$/, '');
  return root === '/pricing' || (root !== undefined && LOCALIZED_PRICING_PREFIXES.includes(root));
}

export function filterPlacementClickIds(target: URL, base: URL, cookies: string): boolean {
  if (!CLICK_ID_KEYS.some(key => target.searchParams.has(key))) return false;
  if (isPlacementPricingLink(target, base) && !placementAdsDenied(cookies)) return false;
  for (const key of CLICK_ID_KEYS) target.searchParams.delete(key);
  return true;
}
