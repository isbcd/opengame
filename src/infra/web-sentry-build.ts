import { readFileSync } from 'node:fs';
import path from 'node:path';
import { buildBrowserObservabilityConfig, type BrowserObservabilityInput } from '../../packages/observability/config.ts';
import { prismPublicOrigin } from '../../shared/prism-publication.ts';
import { VERSION } from '../../shared/version.ts';
import type { AppConfig } from './config.ts';

interface StudioOrigins {
  isGame: boolean;
  origin: URL;
  previewOrigin: string | null;
}

export function studioWebObservability(config: AppConfig, root: string, { isGame, origin, previewOrigin }: StudioOrigins) {
  if (isGame && config.APP_DEPLOYMENT_MODE !== 'cloud') return null;
  const product = config.APP_PRODUCT;
  const input = isGame ? readWebSentryBuild(root, product, config.SENTRY_ENVIRONMENT, origin) : {
    dsn: config.SENTRY_WEB_DSN,
    environment: config.SENTRY_ENVIRONMENT ?? config.NODE_ENV,
    release: config.SENTRY_RELEASE ?? `${product}@${VERSION}`,
  };
  return buildBrowserObservabilityConfig({
    ...input,
    tracesSampleRate: config.SENTRY_TRACES_SAMPLE_RATE,
    previewOrigin,
    appVersion: VERSION,
    deploymentMode: 'cloud-container',
  });
}

// Only trust the configured public origin, never a request Host header.
function isManagedOrigin(origin: URL, product: string, environment: string): boolean {
  if (origin.protocol !== 'https:' || origin.port) return false;
  // Use the fixed first-party domains shared with the public asset service.
  const domain = new URL(prismPublicOrigin(environment === 'production' ? 'prod' : 'dev')).hostname;
  if (!domain.startsWith('r.')) return false;
  const suffix = domain.slice(2);
  const [site, ...rest] = origin.hostname.split('.');
  const parent = rest.join('.');
  if (environment === 'production') return site === 'apps' && parent === suffix;
  if (environment === 'test') return site === 'apps' && parent === `open-design.${suffix}`;
  return site.startsWith(`${product}-`) && (parent === suffix || parent === `open-design.${suffix}`);
}

/** OpenGame images must never fall back to the shared runtime's Web DSN or version. */
function readWebSentryBuild(root: string, product: string, deployment: string | undefined, origin: URL): BrowserObservabilityInput {
  try {
    const build = JSON.parse(readFileSync(path.join(root, 'shared/web-sentry.json'), 'utf8'));
    if (typeof build.dsn !== 'string' || typeof build.commit !== 'string' || !/^[a-f0-9]{12}$/.test(build.commit)) return {};
    // Test and lanes promote the same image and both declare "test". Only lanes
    // have an opengame-<lane> host in the deployment's configured public origin.
    const environment = build.environment || (deployment === 'test' && origin.hostname.startsWith(`${product}-`) ? 'lane' : deployment);
    if (environment !== 'production' && environment !== 'test' && environment !== 'lane') return {};
    if (!isManagedOrigin(origin, product, environment)) return {};
    return { dsn: build.dsn, environment, release: `${product}@${build.commit}` };
  } catch (error) {
    // Local and source installs have no image metadata.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('Unable to read the browser monitoring build configuration.');
    }
    return {};
  }
}
