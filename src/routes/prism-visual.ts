import type { Hono } from 'hono';
import { buildStudioPrismVisualConfig, encryptStudioVisualEnvelope } from '../../shared/prism-visual-manifest.ts';

export interface PrismVisualRouteConfig {
  PRISM_CONTENT_ENV?: string;
  GIT_SHA?: string;
  PRISM_VISUAL_PUBLIC_KEY_PEM?: string;
  PRISM_VISUAL_KEY_ID?: string;
}

export function registerPrismVisualRoute<Env extends Record<string, unknown>>(
  app: Hono<Env>,
  config: PrismVisualRouteConfig,
): void {
  // Dev/staging serves plaintext; production encrypts and fails closed (404) when the public key is unset.
  app.get('/prism-visual.json', () => {
    const visualEnv: 'dev' | 'prod' = config.PRISM_CONTENT_ENV === 'prod' ? 'prod' : 'dev';
    const manifest = buildStudioPrismVisualConfig({
      environment: visualEnv,
      buildRef: config.GIT_SHA ?? null,
      includeStandaloneRoute: true,
    });
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
    };
    if (visualEnv === 'prod') {
      const publicKeyPem = config.PRISM_VISUAL_PUBLIC_KEY_PEM;
      if (!publicKeyPem) {
        return new Response('Not Found', {
          status: 404,
          headers: { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' },
        });
      }
      const kid = config.PRISM_VISUAL_KEY_ID ?? 'prism-visual-v1';
      return new Response(JSON.stringify(encryptStudioVisualEnvelope(manifest, publicKeyPem, kid)), {
        status: 200,
        headers,
      });
    }
    return new Response(JSON.stringify(manifest), { status: 200, headers });
  });
}
