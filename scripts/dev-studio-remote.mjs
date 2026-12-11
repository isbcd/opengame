#!/usr/bin/env node
/**
 * Start the local Studio Vite dev server (HMR) proxied to a remote cloud/test environment.
 * Intended for UI/product/ops development without running Docker, Postgres, Redis, or S3 locally.
 *
 * Usage:
 *   npm run dev:studio:remote -- --target=https://<your-test-env>
 *   # Or put APP_REMOTE_STUDIO_ORIGIN=https://<your-test-env> in gitignored .env.local and run:
 *   npm run dev:studio:remote
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeEnv } from '../shared/runtime-env.ts';
import { parseEnvFile, parseRemoteOrigin } from '../studio/remoteDevProxy.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function loadLocalEnvDefaults() {
  const merged = {};
  for (const filename of ['.env.local', '.env.development.local']) {
    const filePath = path.join(repoRoot, filename);
    if (!existsSync(filePath)) continue;
    try {
      Object.assign(merged, parseEnvFile(readFileSync(filePath, 'utf8')));
    } catch {
      // Ignore unreadable optional local env file.
    }
  }
  return merged;
}

function readArgValue(argv, flag) {
  const prefix = `${flag}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === flag && argv[i + 1]) return argv[i + 1];
  }
  return undefined;
}

function main() {
  const argv = process.argv.slice(2);
  const localEnv = loadLocalEnvDefaults();
  const env = { ...localEnv, ...process.env };

  const targetArg = readArgValue(argv, '--target') ?? env.APP_REMOTE_STUDIO_ORIGIN;
  const portRaw = readArgValue(argv, '--port') ?? env.REMOTE_STUDIO_PORT ?? String(runtimeEnv.number('devVitePort', 5173));
  const cookieArg = readArgValue(argv, '--cookie') ?? env.APP_REMOTE_STUDIO_COOKIE ?? env.DEV_CLOUD_COOKIE;
  const tokenArg = readArgValue(argv, '--token') ?? env.APP_REMOTE_STUDIO_TOKEN ?? env.DEV_CLOUD_TOKEN;

  if (!targetArg) {
    console.error(
      [
        '[dev:studio:remote] Missing remote backend origin.',
        '',
        'Provide a target via CLI flag:',
        '  npm run dev:studio:remote -- --target=https://<your-test-env>',
        '',
        'Or save it once in gitignored .env.local:',
        '  APP_REMOTE_STUDIO_ORIGIN=https://<your-test-env>',
        '  # Optional for signed-in UI testing (or configure live at http://127.0.0.1:5173/__dev-auth):',
        '  # APP_REMOTE_STUDIO_COOKIE=om_session=...',
        '  # APP_REMOTE_STUDIO_TOKEN=...',
      ].join('\n'),
    );
    process.exit(1);
  }

  const target = parseRemoteOrigin(targetArg);
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[dev:studio:remote] Invalid port: ${portRaw}`);
    process.exit(1);
  }

  const viteBin = path.join(
    repoRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'vite.cmd' : 'vite',
  );
  if (!existsSync(viteBin)) {
    console.error('[dev:studio:remote] Vite binary not found. Run `npm install` first.');
    process.exit(1);
  }

  console.log(`[dev:studio:remote] Studio HMR:     http://127.0.0.1:${port}/explore`);
  console.log(`[dev:studio:remote] Remote backend: ${target.origin}`);
  console.log(`[dev:studio:remote] Auth helper:    http://127.0.0.1:${port}/__dev-auth`);

  const childEnv = {
    ...process.env,
    APP_REMOTE_STUDIO_ORIGIN: target.origin,
    ...(cookieArg ? { APP_REMOTE_STUDIO_COOKIE: cookieArg } : {}),
    ...(tokenArg ? { APP_REMOTE_STUDIO_TOKEN: tokenArg } : {}),
  };

  const child = spawn(
    viteBin,
    ['--config', 'studio/vite.remote.config.ts', '--host', '127.0.0.1', '--port', String(port)],
    {
      cwd: repoRoot,
      env: childEnv,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    },
  );

  const forward = signal => {
    try {
      child.kill(signal);
    } catch {
      // Ignore already exited child.
    }
  };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
  child.on('exit', code => process.exit(code ?? 0));
}

main();
