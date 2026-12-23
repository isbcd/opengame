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
  clearLandingHomeHandoffPointer,
  deleteLandingHomeHandoff,
  evaluateHandoffAccountMatch,
  getOrCreateLandingTabId,
  isGuestHandoffAuthorizedInCurrentTab,
  peekLandingHomeHandoffId,
  readLandingHomeHandoff,
} from './landingHomeHandoff';
import { readSuperAgentPromptLink, SUPER_AGENT_PROMPT_PARAMS, withoutSuperAgentPromptLink } from './superAgentPromptLink';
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
  onChatIdChange: (id: string | null, replace?: boolean, mode?: SuperAgentCreationModeId | null) => void;
  applyPendingHandoff: () => void;
}

interface PendingModelDispatch {
  handoffId: string;
  targetModel: string;
  expectedAccount: string | null;
  payload: SuperAgentHandoffPayload;
  urlHref: string;
}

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

async function fetchHostedAppUserId(): Promise<string | null> {
  try {
    const account = await readHostedAccountSummary(false, true);
    return account.state === 'signed-in' ? (account.appUserId ?? null) : null;
  } catch {
    console.warn('[useLandingHomeHandoff] Account unavailable. Waiting for a verified session.');
    return null;
  }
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
        if (queued.expectedAccount) {
          const current = await fetchHostedAppUserId();
          if (!current || currentGameUrl().href !== queued.urlHref) return;
          if (current !== queued.expectedAccount) {
            await deleteLandingHomeHandoff(queued.handoffId);
            replaceGameUrl(withoutSuperAgentPromptLink(queued.urlHref));
            return;
          }
        }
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
    const explicitId = url.searchParams.get('home_handoff');
    const hasLink = SUPER_AGENT_PROMPT_PARAMS.some(key => url.searchParams.has(key)) || url.searchParams.has('remix');
    const homeHandoffId = hasLink ? explicitId : peekLandingHomeHandoffId(url.search);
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
      void (async () => {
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

          let expectedAccount: string | null = null;
          let accountMatch: ReturnType<typeof evaluateHandoffAccountMatch> = 'match';
          if (getCachedCloudDisklessMode()) {
            const currentAppUserId = await fetchHostedAppUserId();
            if (!currentAppUserId) return;
            expectedAccount = currentAppUserId;
            accountMatch = evaluateHandoffAccountMatch(peeked, currentAppUserId);
            if (accountMatch === 'pending') return;
            if (accountMatch === 'mismatch') {
              await deleteLandingHomeHandoff(homeHandoffId);
              replaceGameUrl(withoutSuperAgentPromptLink(url.href));
              completedOrSettled = true;
              return;
            }
          } else {
            accountMatch = peeked.ownerKind === 'unknown' ? 'unverified' : 'match';
          }

          // 2. Check the latest `agentsLoaded` value after async reads so mid-flight loads are not missed.
          if (peeked.model && !latestRef.current.agentsLoaded) return;

          // 3. Atomically claim in a single readwrite IndexedDB transaction (only 1 tab ever auto-sends).
          const claimed = await claimLandingHomeHandoff(homeHandoffId, tabId);
          if (claimed.status === 'claimed-by-other' || claimed.status === 'missing') {
            replaceGameUrl(withoutSuperAgentPromptLink(url.href));
            completedOrSettled = true;
            return;
          }

          const { record } = claimed;
          let canAutoSend = claimed.canAutoSend && record.rolloutAutoSend === true &&
            getCachedCloudDisklessMode() && explicitId === record.id;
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
            } else {
              canAutoSend = false;
            }
          }

          // 4. Upload attachments; if any file fails, stop and prefill for manual send.
          const { attachments: uploadedAttachments, failedCount } = await uploadHandoffFiles(record.files);
          if (failedCount > 0) {
            canAutoSend = false;
          }

          // Re-verify appUserId after async uploads: only delete the draft on confirmed mismatch;
          // a transient failure keeps the claim so a later retry can only prefill.
          if (expectedAccount) {
            const appUserIdAfter = await fetchHostedAppUserId();
            if (!appUserIdAfter || currentGameUrl().href !== url.href) return;
            if (appUserIdAfter !== expectedAccount || evaluateHandoffAccountMatch(record, appUserIdAfter) === 'mismatch') {
              await deleteLandingHomeHandoff(homeHandoffId);
              replaceGameUrl(withoutSuperAgentPromptLink(url.href));
              completedOrSettled = true;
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
              expectedAccount,
              payload,
              urlHref: url.href,
            };
            completedOrSettled = true;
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
    if (hasLink && !explicitId) clearLandingHomeHandoffPointer();
    const link = readSuperAgentPromptLink(url.search);
    if (!link) return;
    replaceGameUrl(withoutSuperAgentPromptLink(url.href));
    holdSuperAgentHandoff(link);
    if (chatId) onChatIdChange(null, true, link.mode ?? null);
    else applyPendingHandoff();
  }, [active, agents, agentsLoaded, chatId, cloudAccountEpoch, cloudGuest, onChatIdChange, applyPendingHandoff, retryTick, routedChatIdRef, selection.engine, selection.model, setSelection]);
}
