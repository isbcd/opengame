import { randomUUID } from 'node:crypto';
import { isUuid } from '../../shared/project-validation.ts';
import { sanitizeHookId } from '../cloud-tracking-identifiers.ts';
import type { CloudTrackingHandle } from '../cloud-tracking.ts';
import type { AuthKeyValueCache } from './key-value-cache.ts';
import { readBrowserSessionToken } from './session.ts';
import { sha256Hex } from './store.ts';
import type { Context } from 'hono';
import { sanitizeV2EntityId, sanitizeV2Uuid } from '../../tracking/v2/contract.ts';
import type { OidcJourneyStageEvent, VerifiedOidcTransaction } from './oidc.ts';

export function isAuthJourneyTrackingSuppressed(dnt: string | undefined, gpc: string | undefined, tracking: string | undefined): boolean {
  return dnt === '1' || gpc === '1' || tracking === 'off';
}

export type AuthJourneyEmitter = (
  event: OidcJourneyStageEvent,
  context?: { deviceId?: string; accountId?: string; workspaceId?: string },
) => void;

export function createAuthJourneyEmitter(tracking: CloudTrackingHandle | undefined): AuthJourneyEmitter {
  return (event, context) => {
    try {
      emitAuthJourneyStage(tracking, event, context);
    } catch {
      // Telemetry failures must never interrupt authentication.
    }
  };
}

export function resolveAuthJourneyId(
  trackingSuppressed: boolean,
  requested: string | undefined,
  entryId: string | undefined,
): string | undefined {
  if (trackingSuppressed) return undefined;
  return sanitizeV2Uuid(requested) ?? sanitizeV2Uuid(entryId) ?? randomUUID();
}

export function createOidcLoginJourney(
  emit: AuthJourneyEmitter,
  trackingSuppressed: boolean,
  requested: string | undefined,
  entryId: string | undefined,
  hookId: string | undefined,
  attemptId: string | undefined,
  deviceId: string | undefined,
  transport: OidcJourneyStageEvent['transport'],
): { journeyId: string | undefined; transport: OidcJourneyStageEvent['transport']; onJourneyStage: (event: OidcJourneyStageEvent) => void } {
  const journeyId = resolveAuthJourneyId(trackingSuppressed, requested, entryId);
  if (journeyId) emit({ journeyId, transport, hookId, entryId, attemptId, stage: 'entry_start' }, { deviceId });
  return { journeyId, transport, onJourneyStage: event => emit(event, { deviceId }) };
}

export function emitAuthJourneyStage(
  tracking: CloudTrackingHandle | undefined,
  event: OidcJourneyStageEvent,
  context: { deviceId?: string; accountId?: string; workspaceId?: string } = {},
): void {
  if (!tracking || !isUuid(event.journeyId)) return;
  const hookId = sanitizeHookId(event.hookId);
  const entryId = sanitizeV2EntityId(event.entryId);
  const attemptId = sanitizeV2EntityId(event.attemptId);
  tracking.trackAuthJourneyStage(
    {
      ...(context.accountId ? { accountId: context.accountId } : {}),
      ...(context.workspaceId ? { workspaceId: context.workspaceId } : {}),
      ...(context.deviceId ? { deviceId: context.deviceId } : {}),
      ...(!context.accountId && !context.deviceId ? { anonymousKey: event.journeyId } : {}),
    },
    {
      journey_id: event.journeyId,
      stage: event.stage,
      transport: event.transport,
      ...(hookId ? { hook_id: hookId } : {}),
      ...(entryId ? { entry_id: entryId } : {}),
      ...(attemptId ? { attempt_id: attemptId } : {}),
    },
  );
}

export function suppressed(c: Context): boolean {
  return isAuthJourneyTrackingSuppressed(c.req.header('dnt'), c.req.header('sec-gpc'), c.req.query('tracking'));
}

type Journey = Omit<OidcJourneyStageEvent, 'stage'>;

export function verifiedJourney(c: Context, meta: VerifiedOidcTransaction): Journey | undefined {
  if (!meta.journeyId || meta.trackingSuppressed || suppressed(c)) return;
  const { journeyId, transport, hookId, entryId, attemptId } = meta;
  return { journeyId, transport, hookId, entryId, attemptId };
}

// Keep correlation server-side. Existing session and diagnostic cookies remain unchanged.
export function established(
  cache: AuthKeyValueCache | undefined, emit: AuthJourneyEmitter, journey: Journey | undefined,
  sessionHash: string, accountId: string, workspaceId: string,
): void {
  if (!journey) return;
  emit({ ...journey, stage: 'session_established' }, { accountId, workspaceId });
  void saveJourney(cache, sessionHash, journey, 60);
}

export async function saveJourney(cache: AuthKeyValueCache | undefined, key: string, journey: Journey, ttl: number) {
  try {
    await cache?.set('om:journey:' + key, JSON.stringify(journey), ttl);
  } catch {
    // A missed probe is preferable to failing login.
  }
}

export async function takeJourney(cache: AuthKeyValueCache | undefined, key: string): Promise<Journey | undefined> {
  try {
    const raw = await cache?.getdel?.('om:journey:' + key);
    if (raw) return JSON.parse(raw);
  } catch {
    // Optional telemetry may be unavailable.
  }
}

export async function probe(
  c: Context, cache: AuthKeyValueCache | undefined, tracking: CloudTrackingHandle | undefined,
  cookies: Record<string, string>, authenticated: boolean,
) {
  if (!tracking || !authenticated || c.req.header('authorization')) return;
  const token = readBrowserSessionToken(cookies);
  if (!token) return;
  const journey = await takeJourney(cache, sha256Hex(token));
  if (journey && !suppressed(c)) createAuthJourneyEmitter(tracking)({ ...journey, stage: 'first_probe_succeeded' });
}
