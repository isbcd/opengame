import type { AmrIdentityClient } from '../auth/amr-identity.ts';
import { resolveCloudPilotWriteAccess } from '../auth/cloud-pilot-session.ts';
import type { AuthStore } from '../auth/store.ts';
import type { AuthContext } from '../contracts/auth.ts';
import { createAmrGatedBrainPort, type BillingPreflightBlockedEvent } from '../personal-agent/amr-billing.ts';
import { createHttpLlmBrainPort, resolveEnvLlmConfig } from '../personal-agent/llm-client.ts';
import type { PersonalAgentBrainPort } from '../personal-agent/types.ts';
import type { ChannelActorAction } from './router-helpers.ts';
import type { ChannelOwner, InboundChannelEvent } from './types.ts';

const PA_MODEL_ENV = ['OPEN', 'MOTION_PERSONAL_AGENT_MODEL'].join('');

export type CreateCloudAmrBrainPortOptions = {
  amrApiInternalUrl?: string;
  internalToken?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  onPreflightBlocked?: (event: BillingPreflightBlockedEvent) => void;
};

/**
 * Shared cloud-mode Odi Brain factory used by both API wiring and `worker-channels`.
 * Delegates base URL normalization strictly to `resolveEnvLlmConfig` so both entrypoints
 * hit the canonical `${AMR_API_INTERNAL_URL}/v1/chat/completions` gateway contract.
 */
export function createCloudAmrBrainPort(
  options: CreateCloudAmrBrainPortOptions,
): PersonalAgentBrainPort | undefined {
  const amrBaseUrl = options.amrApiInternalUrl?.trim();
  const internalToken = options.internalToken?.trim();
  if (!amrBaseUrl || !internalToken) return undefined;

  const resolvedConfig = resolveEnvLlmConfig({
    APP_DEPLOYMENT_MODE: 'cloud',
    AMR_API_INTERNAL_URL: amrBaseUrl,
    OPENDESIGN_INTERNAL_API_TOKEN: internalToken,
    ...(options.model?.trim() ? { [PA_MODEL_ENV]: options.model.trim() } : {}),
  });
  if (!resolvedConfig) return undefined;

  const fetchImpl = options.fetchImpl ?? fetch;
  return createAmrGatedBrainPort({
    inner: createHttpLlmBrainPort(() => resolvedConfig, fetchImpl, { cloudMode: true }),
    amrBaseUrl,
    internalToken,
    fetchImpl,
    onPreflightBlocked: options.onPreflightBlocked,
  });
}

export type CreatePgChannelActorAuthorizerOptions = {
  authStore: Pick<AuthStore, 'findMembership'>;
  authMode?: AuthContext['authMode'];
  amrIdentity?: Pick<AmrIdentityClient, 'lookupIdentity'>;
};

/**
 * Verifies workspace membership and live write access (`editor+` role and
 * `effectiveWriteAccess === 'writable'` when AMR identity is configured).
 */
export function createPgChannelActorAuthorizer(
  options: CreatePgChannelActorAuthorizerOptions,
): (
  owner: ChannelOwner,
  event: InboundChannelEvent,
  action: ChannelActorAction,
) => Promise<{ allowed: boolean; reason?: string }> {
  const { authStore, authMode, amrIdentity } = options;
  return async (owner, _event, action) => {
    const membership = await authStore.findMembership(owner.workspaceId, owner.ownerId);
    if (!membership) {
      return { allowed: false, reason: 'not_a_member' };
    }
    if (action === 'read' || action === 'deploy_read') {
      return { allowed: true };
    }
    const writable = await resolveCloudPilotWriteAccess(
      authStore,
      { workspaceId: owner.workspaceId, userId: owner.ownerId },
      { authMode, amrIdentity },
    );
    if (!writable) {
      return { allowed: false, reason: 'workspace_write_forbidden' };
    }
    return { allowed: true };
  };
}
