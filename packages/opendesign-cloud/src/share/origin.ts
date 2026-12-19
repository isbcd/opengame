import { runtimeEnv } from '../../../../shared/runtime-env.ts';
import { CloudError } from '../contracts/errors.ts';
import { previewGuard } from '../preview-guard.ts';

export interface ShareOrigins {
  previewPublicOrigin?: string | undefined;
  appPublicOrigin?: string | undefined;
}

export function resolvePublicShareOrigin({
  previewPublicOrigin = process.env.PREVIEW_PUBLIC_ORIGIN,
  appPublicOrigin = runtimeEnv.get('publicOrigin'),
}: ShareOrigins = {}): string {
  const unavailable = new CloudError('SERVICE_UNAVAILABLE', 'Dedicated cookie-free PREVIEW_PUBLIC_ORIGIN is required');
  // URL normalizes dot paths and empty query/fragment delimiters away.
  if (!previewPublicOrigin || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(previewPublicOrigin)) throw unavailable;
  try {
    const matches = previewGuard(previewPublicOrigin);
    if (appPublicOrigin && matches(new URL(appPublicOrigin).host)) throw unavailable;
    return new URL(previewPublicOrigin).origin;
  } catch {
    throw unavailable;
  }
}
