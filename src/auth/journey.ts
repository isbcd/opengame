import { randomUUID } from 'node:crypto';
import { isUuid } from '../../shared/project-validation.ts';
import { sanitizeHookId } from '../cloud-tracking-identifiers.ts';
import type { CloudTrackingHandle } from '../cloud-tracking.ts';
import type { AppConfig } from '../infra/config.ts';
import { finishOidcProbe, OidcAttempt, type OidcProbeJourneyEvent } from './oidc-diagnostics.ts';
import { sanitizeV2EntityId, sanitizeV2Uuid } from '../../tracking/v2/contract.ts';
import type { OidcJourneyStage, OidcJourneyStageEvent, VerifiedOidcTransaction } from './oidc.ts';

export function isAuthJourneyTrackingSuppressed(dnt: string | undefined, gpc: string | undefined, tracking: string | undefined): boolean {
  return dnt === '1' || gpc === '1' || tracking === 'off';
}

export type AuthJourneyEmitter = (
  event: OidcJourneyStageEvent,
  context?: { deviceId?: string; accountId?: string; workspaceId?: string },
) => void;

export function createAuthJourneyEmitter(tracking: CloudTrackingHandle | undefined): AuthJourneyEmitter {
  return (event, context) => emitAuthJourneyStage(tracking, event, context);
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
  emitOidcEntry(emit, journeyId, transport, hookId, entryId, attemptId, deviceId);
  return { journeyId, transport, onJourneyStage: event => emit(event, { deviceId }) };
}

export function emitAuthJourneyStage(
  tracking: CloudTrackingHandle | undefined,
  event: OidcJourneyStageEvent,
  context: { deviceId?: string; accountId?: string; workspaceId?: string } = {},
): void {
  if (!tracking || !isUuid(event.journeyId)) return;
  const hookId = sanitizeHookId(event.hookId);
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
      ...(event.entryId ? { entry_id: event.entryId } : {}),
      ...(attemptId ? { attempt_id: attemptId } : {}),
    },
  );
}

export function emitOidcJourneyStage(
  emit: AuthJourneyEmitter,
  stage: OidcJourneyStage,
  journeyId: string | undefined,
  trackingSuppressed: boolean,
  meta: Pick<VerifiedOidcTransaction, 'hookId' | 'entryId' | 'attemptId' | 'transport'> | undefined,
  context?: { deviceId?: string; accountId?: string; workspaceId?: string },
): void {
  if (trackingSuppressed || !journeyId || !meta) return;
  emit({
    journeyId,
    stage,
    transport: meta.transport,
    ...(meta.hookId ? { hookId: meta.hookId } : {}),
    ...(meta.entryId ? { entryId: meta.entryId } : {}),
    ...(meta.attemptId ? { attemptId: meta.attemptId } : {}),
  }, context);
}

export function emitJourneyEntryStart(
  emit: AuthJourneyEmitter,
  journeyId: string | undefined,
  transport: OidcJourneyStageEvent['transport'],
  meta: Pick<OidcJourneyStageEvent, 'hookId' | 'entryId' | 'attemptId'> = {},
  context?: { deviceId?: string },
): void {
  if (!journeyId) return;
  emit({ journeyId, stage: 'entry_start', transport, ...meta }, context);
}

export function emitOidcEntry(
  emit: AuthJourneyEmitter,
  journeyId: string | undefined,
  transport: OidcJourneyStageEvent['transport'],
  hookId: string | undefined,
  entryId: string | undefined,
  attemptId: string | undefined,
  deviceId: string | undefined,
): void {
  emitJourneyEntryStart(emit, journeyId, transport, {
    ...(hookId ? { hookId } : {}),
    ...(entryId ? { entryId } : {}),
    ...(attemptId ? { attemptId } : {}),
  }, { deviceId });
}

export function captureOidcTransactionJourney(
  attempt: OidcAttempt,
  emit: AuthJourneyEmitter,
  meta: VerifiedOidcTransaction,
): void {
  attempt.journeyId = meta.journeyId;
  attempt.hookId = meta.hookId;
  attempt.entryId = meta.entryId;
  attempt.attemptId = meta.attemptId;
  attempt.trackingSuppressed = meta.trackingSuppressed;
  attempt.transport = meta.transport;
  emitOidcJourneyStage(emit, 'callback_received', meta.journeyId, meta.trackingSuppressed, meta);
}

export function createOidcTransactionJourneyCallback(
  attempt: OidcAttempt,
  emit: AuthJourneyEmitter,
  onMeta: (meta: VerifiedOidcTransaction) => void,
): (meta: VerifiedOidcTransaction) => void {
  return meta => {
    onMeta(meta);
    captureOidcTransactionJourney(attempt, emit, meta);
  };
}

export function getOidcProbeCookie(attempt: OidcAttempt, config: AppConfig): string | undefined {
  return attempt.probeCookie(config);
}

export function appendProbeCookie(headers: Headers, cookie: string | undefined): void {
  if (cookie) headers.append('Set-Cookie', cookie);
}

export function appendAuthJourneyProbe(
  headers: Headers,
  config: AppConfig,
  cookies: Record<string, string>,
  authenticated: boolean,
  emit: AuthJourneyEmitter,
  context?: { accountId?: string; workspaceId?: string },
  trackingSuppressed = false,
): void {
  const clearProbe = finishAuthJourneyProbe(config, cookies, authenticated, emit, context, trackingSuppressed);
  if (clearProbe) headers.append('Set-Cookie', clearProbe);
}

export function finishAuthJourneyProbe(
  config: AppConfig,
  cookies: Record<string, string>,
  authenticated: boolean,
  emit: AuthJourneyEmitter,
  context?: { accountId?: string; workspaceId?: string },
  trackingSuppressed = false,
): string | undefined {
  return finishOidcProbe(config, cookies, authenticated, (event: OidcProbeJourneyEvent) => emit(event, context), trackingSuppressed);
}

export function finishAuthJourneyProbeWithTracking(
  config: AppConfig,
  cookies: Record<string, string>,
  authenticated: boolean,
  tracking: CloudTrackingHandle | undefined,
): string | undefined {
  return finishAuthJourneyProbe(config, cookies, authenticated, createAuthJourneyEmitter(tracking));
}

export function emitOidcSessionEstablished(
  emit: AuthJourneyEmitter,
  journeyId: string | undefined,
  trackingSuppressed: boolean,
  meta: Pick<VerifiedOidcTransaction, 'hookId' | 'entryId' | 'attemptId' | 'transport'> | undefined,
  accountId: string,
  workspaceId: string,
): void {
  emitOidcJourneyStage(emit, 'session_established', journeyId, trackingSuppressed, meta, { accountId, workspaceId });
}

export function emitOneTapChallengeEntry(
  emit: AuthJourneyEmitter,
  trackingSuppressed: boolean,
  journeyId: string | undefined,
  attemptId: string,
): void {
  if (!trackingSuppressed && journeyId) emit({ journeyId, stage: 'entry_start', transport: 'onetap', attemptId });
}

export function emitOneTapSessionEstablished(
  emit: AuthJourneyEmitter,
  journeyId: string | undefined,
  hookId: string | undefined,
  entryId: string | undefined,
  attemptId: string | undefined,
  accountId: string,
  workspaceId: string,
  config: AppConfig,
): string | undefined {
  if (!journeyId) return undefined;
  emit({ journeyId, stage: 'session_established', transport: 'onetap', ...(hookId ? { hookId } : {}), ...(entryId ? { entryId } : {}), ...(attemptId ? { attemptId } : {}) }, { accountId, workspaceId });
  const attempt = new OidcAttempt(false);
  attempt.journeyId = journeyId;
  attempt.transport = 'onetap';
  attempt.hookId = hookId;
  attempt.entryId = entryId;
  attempt.attemptId = attemptId;
  return attempt.probeCookie(config);
}
