import { apiUrl } from '../../../shared/api-paths';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { AUTH_REQUEST } from '../../../packages/observability/auth-privacy';

it('classifies resolved sign-in paths independently of the query, fragment and business identifiers', () => {
  for (const url of [
    'auth/session', 'https://id.example.test/api/auth', 'https://id.example.test/api/v1/auth/providers', '/cloud-api/auth/session',
    '/studio/_api/game/auth/embedded/start', '/studio/_api/site/motion-api/auth/session',
    'https://id.example.test/api/catalog/../auth/sign-in/email?next=/projects',
  ]) expect(AUTH_REQUEST.test(url), url).toBe(true);
  for (const url of [
    'https://app.example.test/api/catalog?next=/auth/session', apiUrl('catalog#/auth/session'),
    'https://app.example.test/api/projects/auth/files', '/studio/_api/site/cloud-api/projects/auth/files',
    'https://auth/catalog', apiUrl('author'), 'https://app.example.test/api/auth/../catalog',
  ]) expect(AUTH_REQUEST.test(url), url).toBe(false);
});

it('keeps sign-in, registration, verification and session clients on the protected fetch transport', () => {
  const clients = ['EmbeddedLoginModal.tsx', 'AccountSettings.tsx', 'googleOneTap.tsx', 'upgradeIntent.ts', '../api/amrSession.ts'];
  const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
  // Include the direct and popup clients when those optional sign-in routes are present.
  for (const name of ['../api/directEmail.ts', '../api/hostedPopup.ts']) {
    if (existsSync(path(name))) clients.push(name);
  }
  for (const name of [...clients, 'EmbeddedAuthForm.tsx']) {
    const source = readFileSync(path(name), 'utf8');
    expect(source, name).not.toMatch(/\bXMLHttpRequest\b/);
    if (clients.includes(name)) expect(source, name).toMatch(/\bfetch(?:er)?\s*\(/);
  }
});
