import { hasMinRole, hasScope, type AuthContext } from '../contracts/auth.ts';
import type { AppConfig } from '../infra/config.ts';
import { intersectScopesWithRole, type AuthStore, type PatRecord } from './store.ts';

const TEST_ORIGIN = 'https://apps.open-design.powerformer.net';
const FIXED_HOSTS = new Set([new URL(TEST_ORIGIN).hostname, 'apps.open-design.ai']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Subject = Pick<PatRecord, 'userId' | 'workspaceId'>;
export type PatConfig = Partial<Pick<AppConfig, 'APP_PRODUCT' | 'APP_DEPLOYMENT_MODE' | 'AUTH_MODE' |
  'APP_PUBLIC_ORIGIN' | 'APP_TRACKING_ENV' | 'PAT_AUTH_ENABLED' | 'PAT_ALLOWLIST_REQUIRED' | 'PAT_ALLOWLIST'>>;

function parseSubjects(raw: string | undefined): Map<string, number> | undefined {
  // The three fields use ASCII literals only. Count keys before JSON.parse collapses duplicates.
  if (!raw || raw.includes('\\')) return;
  try {
    const rows: unknown = JSON.parse(raw);
    if (!Array.isArray(rows) || !rows.length || raw.match(/"\s*:/g)?.length !== rows.length * 3) return;
    const subjects = new Map<string, number>();
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Object.keys(row).length !== 3) return;
      const { userId, workspaceId, issuedAfter } = row;
      if (typeof userId !== 'string' || typeof workspaceId !== 'string' || !UUID.test(userId) || !UUID.test(workspaceId)) return;
      if (typeof issuedAfter !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(issuedAfter)) return;
      const cutoff = Date.parse(issuedAfter);
      const key = userId + '/' + workspaceId;
      if (new Date(cutoff).toISOString() !== issuedAfter.replace('Z', '.000Z') || subjects.has(key)) return;
      subjects.set(key, cutoff);
    }
    return subjects;
  } catch {
    return;
  }
}

export function patPolicy(config: PatConfig) {
  const origin = config.APP_PUBLIC_ORIGIN;
  const fixed = config.APP_PRODUCT === 'opengame' && config.APP_DEPLOYMENT_MODE === 'cloud'
    && !!origin && FIXED_HOSTS.has(new URL(origin).hostname.replace(/\.$/, ''));
  const restricted = fixed || config.PAT_ALLOWLIST_REQUIRED !== undefined || config.PAT_ALLOWLIST !== undefined;
  const enabled = config.PAT_AUTH_ENABLED === true;
  const subjects = enabled && config.PAT_ALLOWLIST_REQUIRED === 'true' && fixed
    && config.APP_TRACKING_ENV === 'test' && origin === TEST_ORIGIN && config.AUTH_MODE === 'oidc'
    ? parseSubjects(config.PAT_ALLOWLIST) : undefined;

  function allows(subject: Subject, at: number): boolean {
    if (!restricted) return enabled;
    const cutoff = subjects?.get(subject.userId + '/' + subject.workspaceId);
    return cutoff !== undefined && at > cutoff && Date.now() > cutoff;
  }
  return {
    restricted,
    visible(auth?: AuthContext) {
      return restricted ? !!auth && auth.authMethod === 'session_cookie' && allows(auth, Date.now()) : enabled;
    },
    accepts(row: PatRecord) {
      return allows(row, row.createdAt.getTime());
    },
  };
}

export type PatPolicy = ReturnType<typeof patPolicy>;

export async function pilotPatAccess(
  store: Pick<AuthStore, 'findActivePatById' | 'findMembership'>,
  policy: PatPolicy,
  tokenId: string,
  owner?: Subject,
) {
  const row = await store.findActivePatById(tokenId);
  if (!row || !policy.accepts(row)) return null;
  if (owner && (row.userId !== owner.userId || row.workspaceId !== owner.workspaceId)) return null;
  const membership = await store.findMembership(row.workspaceId, row.userId);
  if (!membership || !hasMinRole(membership, 'editor')) return null;
  const scopes = intersectScopesWithRole(row.scopes, membership.role);
  if (!hasScope({ scopes }, 'projects:write') || !hasScope({ scopes }, 'mcp:tools')) return null;
  return { membership, scopes };
}
