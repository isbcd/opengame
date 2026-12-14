import { billingStudioPath } from '../../shared/billing-return.ts';
import { normalizeStrictHttpsCspOrigin } from '../infra/studio-csp.ts';

export function billingReturnTo(publicOrigin: string, studioPath: string | undefined): string | undefined {
  if (studioPath === undefined) return undefined;
  const origin = normalizeStrictHttpsCspOrigin(publicOrigin);
  if (!origin) return undefined;
  const url = new URL(billingStudioPath(studioPath), origin);
  url.searchParams.set('billingReturn', '1');
  if (url.href.length <= 512) return url.href;
  const fallback = origin + '/settings/subscription?billingReturn=1';
  return fallback.length <= 512 ? fallback : undefined;
}
