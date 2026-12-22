import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import type { SuperAgentContextTag, SuperAgentResourceAttachment } from '../../../shared/super-agent';
import { currentReturnToPath } from '../motion/authRecoveryStore';
import { openEntitlementModal, type EntitlementHookId } from '../motion/entitlementModalBus';
import { isKnownCloudGuest } from '../utils/cloudRuntime';

export type SuperAgentDraftSeed = {
  id: number;
  text: string;
  requestId?: string;
  gameBriefRequestId?: string;
  remix?: boolean;
  hiddenInstructions?: string;
  contextTags?: SuperAgentContextTag[];
  mode?: SuperAgentHandoffPayload['mode'];
  designModule?: SuperAgentHandoffPayload['designModule'];
  motionOptions?: SuperAgentHandoffPayload['motionOptions'];
};

export function buildSuperAgentDraftSeed(id: number, payload: SuperAgentHandoffPayload): SuperAgentDraftSeed {
  return {
    id,
    text: payload.prompt,
    ...(payload.requestId ? { requestId: payload.requestId } : {}),
    ...(payload.hiddenInstructions ? { hiddenInstructions: payload.hiddenInstructions } : {}),
    ...(payload.contextTags?.length ? { contextTags: payload.contextTags } : {}),
    ...(payload.motionOptions ? { motionOptions: payload.motionOptions } : {}),
    mode: payload.mode,
    ...(payload.designModule ? { designModule: payload.designModule } : {}),
  };
}

export function isUnauthorizedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { status?: unknown; code?: unknown; errorCode?: unknown; authRecovery?: { kind?: unknown } };
  if (candidate.authRecovery?.kind === 'auth_required') return true;
  if (candidate.status === 401) return true;
  const code = typeof candidate.errorCode === 'string' ? candidate.errorCode : typeof candidate.code === 'string' ? candidate.code : '';
  return /^(?:AUTH_REQUIRED|UNAUTHORIZED|UNAUTHENTICATED|SESSION_EXPIRED|REAUTH_REQUIRED)$/i.test(code);
}

function isCloudGuest(cloud: boolean, guest: boolean): boolean {
  return cloud && (guest || isKnownCloudGuest());
}

function openGuestModal(hookId: EntitlementHookId, studioId?: string): void {
  openEntitlementModal({
    mode: 'guest',
    hookId,
    returnTo: currentReturnToPath(),
    preferPopup: true,
    ...(studioId ? { attribution: { studioId } } : {}),
  });
}

export function openSuperAgentGuestSignIn(options: {
  cloud: boolean;
  guest?: boolean;
  hookId: EntitlementHookId;
  studioId?: string;
}): boolean {
  if (!isCloudGuest(options.cloud, Boolean(options.guest))) return false;
  openGuestModal(options.hookId, options.studioId);
  return true;
}

export function applySuperAgentGuestHandoff(options: {
  cloud: boolean;
  guest?: boolean;
  id: number;
  payload: SuperAgentHandoffPayload;
  attachments: SuperAgentResourceAttachment[];
  setAttachments: (value: SuperAgentResourceAttachment[]) => void;
  setDraftSeed: (value: SuperAgentDraftSeed) => void;
}): boolean {
  if (!isCloudGuest(options.cloud, Boolean(options.guest))) return false;
  options.setAttachments(options.attachments);
  options.setDraftSeed(buildSuperAgentDraftSeed(options.id, options.payload));
  const mode = options.payload.mode;
  openGuestModal('studio_generate', mode === 'motion' || mode === 'game' || mode === 'design' ? mode : undefined);
  return true;
}
