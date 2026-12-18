import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { BrowserObservabilityInput } from '../../packages/observability/config.ts';

/** OpenGame images must never fall back to the shared runtime's Web DSN or version. */
export function readWebSentryBuild(root: string, product: string, deployment: string | undefined, hostname: string): BrowserObservabilityInput {
  try {
    const build = JSON.parse(readFileSync(path.join(root, 'shared/web-sentry.json'), 'utf8'));
    if (typeof build.dsn !== 'string' || typeof build.commit !== 'string' || !/^[a-f0-9]{12}$/.test(build.commit)) return {};
    // Test and lanes promote the same image and both declare "test". Only lanes
    // have an opengame-<lane> host in the deployment's configured public origin.
    const environment = build.environment || (deployment === 'test' && hostname.startsWith(`${product}-`) ? 'lane' : deployment);
    if (environment !== 'production' && environment !== 'test' && environment !== 'lane') return {};
    return { dsn: build.dsn, environment, release: `${product}@${build.commit}` };
  } catch (error) {
    // Local and source installs have no image metadata.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('Unable to read the browser monitoring build configuration.');
    }
    return {};
  }
}
