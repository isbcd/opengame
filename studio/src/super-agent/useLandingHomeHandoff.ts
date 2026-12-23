import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import type { LocalAgent } from '../../../shared/local-agents';
import type { SuperAgentResourceAttachment } from '../../../shared/super-agent';
import { currentGameUrl, replaceGameUrl } from '../gameHostBoundary/chrome';
import { readHostedAccountSummary } from '../motion/AccountSettings';
import { holdSuperAgentHandoff } from '../motion/superAgentHandoff';
import { getCachedCloudDisklessMode } from '../utils/cloudRuntime';
import type { AgentSelection } from './ConversationStream';
import type { SuperAgentCreationModeId } from './ModeResourceShowcase';
import {
  buildLandingHomeHandoffPayload,
  claimLandingHomeHandoff,
  deleteLandingHomeHandoff,
  evaluateHandoffAccountMatch,
  getOrCreateLandingTabId,
  isGuestHandoffAuthorizedInCurrentTab,
  isHandoffExpired,
  isKnownLandingMediaModel,
  peekLandingHomeHandoffId,
  readLandingHomeHandoff,
} from './landingHomeHandoff';
import { readSuperAgentPromptLink, withoutSuperAgentPromptLink } from './superAgentPromptLink';
import { uploadSuperAgentFile } from './superAgentClient';

interface LandingHomeHandoffOptions {
  active: boolean;
  agents: readonly LocalAgent[];
  agentsLoaded: boolean;
  chatId: string | null;
  cloudGuest: boolean;
  cloudAccountEpoch: number;
  selection: AgentSelection;
  routedChatIdRef: { current: string | null };
  setSelection: Dispatch<SetStateAction<AgentSelection>>;
  markModelPicked: () => void;
  onChatIdChange: (id: string | null, replace?: boolean, mode?: SuperAgentCreationModeId | null) => void;
  applyPendingHandoff: () => void;
}

interface PendingModelDispatch {
  handoffId: string;
  targetModel: string;
  payload: SuperAgentHandoffPayload;
  urlHref: string;
}

interface HostedAccountIdentity {
  appUserId: string | null;
  workspaceId: string | null;
}

type HostedAccountRead =
  | { status: 'signed-in'; identity: HostedAccountIdentity }
  | { status: 'signed-out' }
  | { status: 'unavailable' };

async function uploadHandoffFiles(
  files: File[],
): Promise<{ attachments: SuperAgentResourceAttachment[]; failedCount: number }> {
  if (files.length === 0) return { attachments: [], failedCount: 0 };
  const results = await Promise.allSettled(files.map(file => uploadSuperAgentFile(file)));
  const attachments: SuperAgentResourceAttachment[] = [];
  let failedCount = 0;
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value) attachments.push(result.value);
    else failedCount += 1;
  }
  return { attachments, failedCount };
}

async function readHostedAccountIdentity(): Promise<HostedAccountRead> {
  try {
    const account = await readHostedAccountSummary(false, true);
    if (account.state === 'signed-in') {
      return {
        status: 'signed-in',
        identity: {
          appUserId: account.appUserId?.trim() || null,
          workspaceId: account.activeWorkspace?.id?.trim() || null,
        },
      };
    }
    if (account.state === 'signed-out' || account.state === 'reauth-required') {
      return { status: 'signed-out' };
    }
    return { status: 'unavailable' };
  } catch (error) {
    console.warn('[useLandingHomeHandoff] failed to read hosted account summary', error);
    return { status: 'unavailable' };
  }
}

function sameHostedAccountIdentity(left: HostedAccountIdentity, right: HostedAccountIdentity): boolean {
  return left.appUserId === right.appUserId && left.workspaceId === right.workspaceId;
}

export function useLandingHomeHandoff({
  active,
  agents,
  agentsLoaded,
  chatId,
  cloudGuest,
  cloudAccountEpoch,
  selection,
  routedChatIdRef,
  setSelection,
  markModelPicked,
  onChatIdChange,
  applyPendingHandoff,
}: LandingHomeHandoffOptions): void {
  const consumingLandingHandoffRef = useRef<string | null>(null);
  const pendingModelDispatchRef = useRef<PendingModelDispatch | null>(null);
  const retryQueuedRef = useRef(false);
  const [retryTick, setRetryTick] = useState(0);

  // Always read the latest readiness state inside async steps so mid-flight updates
  // to `agentsLoaded` or account identity are never dropped by stale closures.
  const latestRef = useRef({ agents, agentsLoaded, selection, cloudAccountEpoch });
  latestRef.current = { agents, agentsLoaded, selection, cloudAccountEpoch };

  // Dispatch queued handoff once the selected model has taken effect in React state.
  useEffect(() => {
    const queued = pendingModelDispatchRef.current;
    if (!active || !queued) return;
    if (selection.model !== queued.targetModel) return;
    pendingModelDispatchRef.current = null;
    void (async () => {
      try {
        holdSuperAgentHandoff(queued.payload);
        await deleteLandingHomeHandoff(queued.handoffId);
        replaceGameUrl(withoutSuperAgentPromptLink(queued.urlHref));
        if (routedChatIdRef.current) onChatIdChange(null, true, queued.payload.mode ?? null);
        else applyPendingHandoff();
      } finally {
        if (consumingLandingHandoffRef.current === queued.handoffId) {
          consumingLandingHandoffRef.current = null;
        }
      }
    })();
  }, [active, applyPendingHandoff, onChatIdChange, routedChatIdRef, selection.model]);

  useEffect(() => {
    if (!active || typeof window === 'undefined') return;
    if (pendingModelDispatchRef.current) return;
    const url = currentGameUrl();
    const homeHandoffId = peekLandingHomeHandoffId(url.search);
    if (homeHandoffId) {
      if (cloudGuest) return;
      if (consumingLandingHandoffRef.current === homeHandoffId) {
        // Readiness dependencies (agentsLoaded / cloudAccountEpoch) changed while a check
        // was already in flight: schedule a re-run if the in-flight pass exits early.
        retryQueuedRef.current = true;
        return;
      }
      consumingLandingHandoffRef.current = homeHandoffId;
      retryQueuedRef.current = false;
      const fallbackLink = readSuperAgentPromptLink(url.search);
      const tabId = getOrCreateLandingTabId();
      let completedOrSettled = false;
      const attemptAccountEpoch = latestRef.current.cloudAccountEpoch;
      const tracksCloudAccountEpoch = getCachedCloudDisklessMode();
      const accountEpochChanged = () => (
        tracksCloudAccountEpoch && latestRef.current.cloudAccountEpoch !== attemptAccountEpoch
      );
      void (async () => {
        const rejectStaleUpload = async () => {
          await deleteLandingHomeHandoff(homeHandoffId);
          replaceGameUrl(withoutSuperAgentPromptLink(url.href));
          completedOrSettled = true;
        };
        try {
          // 1. Peek without claiming so we can verify account ownership (by appUserId)
          // and wait for model catalog before acquiring the cross-tab processing lock.
          const peeked = await readLandingHomeHandoff(homeHandoffId);
          if (!peeked) {
            await deleteLandingHomeHandoff(homeHandoffId);
            replaceGameUrl(withoutSuperAgentPromptLink(url.href));
            completedOrSettled = true;
            if (fallbackLink) {
              holdSuperAgentHandoff(fallbackLink);
              if (routedChatIdRef.current) onChatIdChange(null, true, fallbackLink.mode ?? null);
              else applyPendingHandoff();
            }
            return;
          }

          // 1b. Guest handoffs belong strictly to the originating tab: if opened in
          // another tab, do nothing and leave the draft untouched for the original tab.
          if (peeked.ownerKind === 'guest' && !isGuestHandoffAuthorizedInCurrentTab(peeked.id)) {
            completedOrSettled = true;
            return;
          }

          let accountMatch: ReturnType<typeof evaluateHandoffAccountMatch> = 'match';
          let signedInIdentityBeforeUpload: HostedAccountIdentity | null = null;
          if (getCachedCloudDisklessMode()) {
            if (peeked.ownerKind === 'authenticated') {
              const currentAccount = await readHostedAccountIdentity();
              if (currentAccount.status !== 'signed-in') return;
              accountMatch = evaluateHandoffAccountMatch(peeked, currentAccount.identity.appUserId);
              if (accountMatch === 'pending') return;
              if (accountMatch === 'mismatch') {
                await deleteLandingHomeHandoff(homeHandoffId);
                replaceGameUrl(withoutSuperAgentPromptLink(url.href));
                completedOrSettled = true;
                return;
              }
              signedInIdentityBeforeUpload = currentAccount.identity;
            } else if (peeked.ownerKind === 'guest') {
              const currentAccount = await readHostedAccountIdentity();
              if (currentAccount.status !== 'signed-in') return;
              signedInIdentityBeforeUpload = currentAccount.identity;
            } else {
              accountMatch = 'unverified';
            }
          } else {
            accountMatch = peeked.ownerKind === 'unknown' ? 'unverified' : 'match';
          }

          // 2. Check the latest `agentsLoaded` value after async reads so mid-flight loads are not missed.
          // For media models (video/image/audio), the canonical media catalog is already bundled;
          // for text models in non-cloud mode, wait until the active engine's own model list is present.
          const peekedIsMediaModel = isKnownLandingMediaModel(peeked.model, peeked.mode);
          if (peeked.model && !peekedIsMediaModel) {
            if (!latestRef.current.agentsLoaded) return;
            if (!getCachedCloudDisklessMode()) {
              const selectedEngine = latestRef.current.agents.find(
                item => item.id === latestRef.current.selection.engine,
              );
              if (!selectedEngine || !Array.isArray(selectedEngine.models)) return;
            }
          }
          if (accountEpochChanged()) {
            retryQueuedRef.current = true;
            return;
          }

          // 3. Atomically claim in a single readwrite IndexedDB transaction (only 1 tab ever auto-sends).
          const claimed = await claimLandingHomeHandoff(homeHandoffId, tabId);
          if (claimed.status === 'missing') {
            await deleteLandingHomeHandoff(homeHandoffId);
            replaceGameUrl(withoutSuperAgentPromptLink(url.href));
            completedOrSettled = true;
            if (fallbackLink) {
              holdSuperAgentHandoff(fallbackLink);
              if (routedChatIdRef.current) onChatIdChange(null, true, fallbackLink.mode ?? null);
              else applyPendingHandoff();
            }
            return;
          }
          if (claimed.status === 'claimed-by-other') {
            replaceGameUrl(withoutSuperAgentPromptLink(url.href));
            completedOrSettled = true;
            return;
          }
          if (accountEpochChanged()) {
            await rejectStaleUpload();
            return;
          }

          const { record } = claimed;
          let canAutoSend = claimed.canAutoSend && record.rolloutAutoSend === true;
          if (accountMatch === 'unverified') {
            canAutoSend = false;
          }

          let matchedModelId: string | null = null;
          const liveSelection = latestRef.current.selection;
          if (record.model) {
            const wanted = record.model.trim().toLowerCase();
            const availableAgents = latestRef.current.agents;
            const preferredAgent = availableAgents.find(item => item.id === liveSelection.engine);
            const matchModel = (agent: LocalAgent | undefined) => agent?.models?.find(
              model => model.id.toLowerCase() === wanted || model.label.toLowerCase() === wanted,
            );
            const matched = matchModel(preferredAgent)
              ?? availableAgents.map(matchModel).find(Boolean);
            if (matched) {
              matchedModelId = matched.id;
            } else if (!isKnownLandingMediaModel(record.model, record.mode)) {
              canAutoSend = false;
            }
          }

          // 4. Upload attachments; if any file fails, stop and prefill for manual send.
          const { attachments: uploadedAttachments, failedCount } = await uploadHandoffFiles(record.files);
          if (failedCount > 0) {
            canAutoSend = false;
          }
          // Re-check 15-minute TTL after slow uploads so an expired draft is never auto-sent.
          if (record.createdAt !== undefined && isHandoffExpired(record.createdAt)) {
            await rejectStaleUpload();
            return;
          }
          if (accountEpochChanged()) {
            await rejectStaleUpload();
            return;
          }

          // Keep the handoff bound to the signed-in account and workspace that accepted its files.
          // A confirmed identity change aborts the transfer; an inconclusive read keeps the
          // draft available so a queued readiness retry can verify it before dispatching.
          if (signedInIdentityBeforeUpload) {
            const accountAfterUpload = await readHostedAccountIdentity();
            if (accountAfterUpload.status === 'unavailable') {
              return;
            }
            if (
              accountEpochChanged()
              || accountAfterUpload.status === 'signed-out'
              || !sameHostedAccountIdentity(signedInIdentityBeforeUpload, accountAfterUpload.identity)
            ) {
              await rejectStaleUpload();
              return;
            }
          }

          const payload = buildLandingHomeHandoffPayload(record, uploadedAttachments, { autoSend: canAutoSend });

          // 5. If switching models, keep consumingLandingHandoffRef locked until the
          // deferred dispatch deletes the draft and cleans the URL.
          if (matchedModelId && latestRef.current.selection.model !== matchedModelId) {
            pendingModelDispatchRef.current = {
              handoffId: homeHandoffId,
              targetModel: matchedModelId,
              payload,
              urlHref: url.href,
            };
            completedOrSettled = true;
            markModelPicked();
            setSelection(prev => (prev.model === matchedModelId ? prev : { ...prev, model: matchedModelId }));
            return;
          }

          holdSuperAgentHandoff(payload);
          await deleteLandingHomeHandoff(homeHandoffId);
          replaceGameUrl(withoutSuperAgentPromptLink(url.href));
          completedOrSettled = true;
          if (routedChatIdRef.current) onChatIdChange(null, true, payload.mode ?? null);
          else applyPendingHandoff();
        } finally {
          if (!pendingModelDispatchRef.current && consumingLandingHandoffRef.current === homeHandoffId) {
            consumingLandingHandoffRef.current = null;
            if (!completedOrSettled && retryQueuedRef.current) {
              retryQueuedRef.current = false;
              setRetryTick(tick => tick + 1);
            }
          }
        }
      })();
      return;
    }
    const link = readSuperAgentPromptLink(url.search);
    if (!link) return;
    replaceGameUrl(withoutSuperAgentPromptLink(url.href));
    holdSuperAgentHandoff(link);
    if (chatId) onChatIdChange(null, true, link.mode ?? null);
    else applyPendingHandoff();
  }, [active, agents, agentsLoaded, chatId, cloudAccountEpoch, cloudGuest, markModelPicked, onChatIdChange, applyPendingHandoff, retryTick, routedChatIdRef, selection.engine, selection.model, setSelection]);
}
