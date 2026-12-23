import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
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
  onChatIdChange: (id: string | null, replace?: boolean, mode?: SuperAgentCreationModeId | null) => void;
  applyPendingHandoff: () => void;
}

interface PendingModelDispatch {
  handoffId: string;
  targetModel: string;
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
      if (consumingLandingHandoffRef.current === homeHandoffId) return;
      consumingLandingHandoffRef.current = homeHandoffId;
      const fallbackLink = readSuperAgentPromptLink(url.search);
      const tabId = getOrCreateLandingTabId();
      void (async () => {
        try {
          // 1. Peek without claiming so we can verify account ownership (by appUserId)
          // and wait for model catalog before acquiring the cross-tab processing lock.
          const peeked = await readLandingHomeHandoff(homeHandoffId);
          if (!peeked) {
            await deleteLandingHomeHandoff(homeHandoffId);
            replaceGameUrl(withoutSuperAgentPromptLink(url.href));
            if (fallbackLink) {
              holdSuperAgentHandoff(fallbackLink);
              if (routedChatIdRef.current) onChatIdChange(null, true, fallbackLink.mode ?? null);
              else applyPendingHandoff();
            }
            return;
          }

          let accountMatch: ReturnType<typeof evaluateHandoffAccountMatch> = 'match';
          if (getCachedCloudDisklessMode()) {
            const account = await readHostedAccountSummary(false, true).catch(() => null);
            const currentAppUserId = account?.state === 'signed-in' ? account.appUserId : null;
            accountMatch = evaluateHandoffAccountMatch(peeked, currentAppUserId);
            if (accountMatch === 'pending') return;
            if (accountMatch === 'mismatch') {
              await deleteLandingHomeHandoff(homeHandoffId);
              replaceGameUrl(withoutSuperAgentPromptLink(url.href));
              return;
            }
          } else {
            accountMatch = peeked.ownerKind === 'unknown' ? 'unverified' : 'match';
          }

          // 2. If the homepage specified a model, wait for the Studio model catalog before claiming.
          if (peeked.model && !agentsLoaded) return;

          // 3. Atomically claim in a single readwrite IndexedDB transaction (only 1 tab ever auto-sends).
          const claimed = await claimLandingHomeHandoff(homeHandoffId, tabId);
          if (claimed.status === 'claimed-by-other') {
            replaceGameUrl(withoutSuperAgentPromptLink(url.href));
            return;
          }
          if (claimed.status === 'missing') {
            replaceGameUrl(withoutSuperAgentPromptLink(url.href));
            return;
          }

          const { record } = claimed;
          let canAutoSend = claimed.canAutoSend;
          if (accountMatch === 'unverified') {
            canAutoSend = false;
          }
          if (record.ownerKind === 'guest' && !isGuestHandoffAuthorizedInCurrentTab(record.id)) {
            canAutoSend = false;
          }

          let matchedModelId: string | null = null;
          if (record.model) {
            const wanted = record.model.trim().toLowerCase();
            const currentAgent = agents.find(item => item.id === selection.engine);
            const matched = currentAgent?.models?.find(
              model => model.id.toLowerCase() === wanted || model.label.toLowerCase() === wanted,
            );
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

          // Re-verify appUserId after async uploads in case the account switched mid-upload.
          if (getCachedCloudDisklessMode() && record.ownerKind === 'authenticated') {
            const accountAfterUpload = await readHostedAccountSummary(false, true).catch(() => null);
            const appUserIdAfter = accountAfterUpload?.state === 'signed-in' ? accountAfterUpload.appUserId : null;
            if (evaluateHandoffAccountMatch(record, appUserIdAfter) !== 'match') {
              await deleteLandingHomeHandoff(homeHandoffId);
              replaceGameUrl(withoutSuperAgentPromptLink(url.href));
              return;
            }
          }

          const payload = buildLandingHomeHandoffPayload(record, uploadedAttachments, { autoSend: canAutoSend });

          // 5. If switching models, keep consumingLandingHandoffRef locked until the
          // deferred dispatch deletes the draft and cleans the URL.
          if (matchedModelId && selection.model !== matchedModelId) {
            pendingModelDispatchRef.current = {
              handoffId: homeHandoffId,
              targetModel: matchedModelId,
              payload,
              urlHref: url.href,
            };
            setSelection(prev => (prev.model === matchedModelId ? prev : { ...prev, model: matchedModelId }));
            return;
          }

          holdSuperAgentHandoff(payload);
          await deleteLandingHomeHandoff(homeHandoffId);
          replaceGameUrl(withoutSuperAgentPromptLink(url.href));
          if (routedChatIdRef.current) onChatIdChange(null, true, payload.mode ?? null);
          else applyPendingHandoff();
        } finally {
          if (!pendingModelDispatchRef.current && consumingLandingHandoffRef.current === homeHandoffId) {
            consumingLandingHandoffRef.current = null;
          }
        }
      })();
      return;
    }
    const link = readSuperAgentPromptLink(url.search);
    if (!link) return;
    replaceGameUrl(withoutSuperAgentPromptLink(url.href));
    // A prompt link always starts a new chat: leave any routed conversation first
    // so its in-flight load is cancelled and cannot reclaim the composer.
    holdSuperAgentHandoff(link);
    if (chatId) onChatIdChange(null, true, link.mode ?? null);
    else applyPendingHandoff();
  }, [active, agents, agentsLoaded, chatId, cloudAccountEpoch, cloudGuest, onChatIdChange, applyPendingHandoff, routedChatIdRef, selection.engine, selection.model, setSelection]);
}
