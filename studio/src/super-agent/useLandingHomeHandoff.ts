import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import type { LocalAgent } from '../../../shared/local-agents';
import type { SuperAgentResourceAttachment } from '../../../shared/super-agent';
import { currentGameUrl, replaceGameUrl } from '../gameHostBoundary/chrome';
import { holdSuperAgentHandoff } from '../motion/superAgentHandoff';
import { getPrivateSwrIdentity } from '../motion/swrCache';
import { getCachedCloudDisklessMode } from '../utils/cloudRuntime';
import type { AgentSelection } from './ConversationStream';
import type { SuperAgentCreationModeId } from './ModeResourceShowcase';
import {
  buildLandingHomeHandoffPayload,
  deleteLandingHomeHandoff,
  evaluateHandoffAccountMatch,
  extractUserIdFromSwrIdentity,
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

  useEffect(() => {
    if (!active || typeof window === 'undefined') return;
    const url = currentGameUrl();
    const homeHandoffId = peekLandingHomeHandoffId(url.search);
    if (homeHandoffId) {
      if (cloudGuest) return;
      if (consumingLandingHandoffRef.current === homeHandoffId) return;
      consumingLandingHandoffRef.current = homeHandoffId;
      const fallbackLink = readSuperAgentPromptLink(url.search);
      void (async () => {
        try {
          const record = await readLandingHomeHandoff(homeHandoffId);
          if (!record) {
            await deleteLandingHomeHandoff(homeHandoffId);
            replaceGameUrl(withoutSuperAgentPromptLink(url.href));
            if (fallbackLink) {
              holdSuperAgentHandoff(fallbackLink);
              if (routedChatIdRef.current) onChatIdChange(null, true, fallbackLink.mode ?? null);
              else applyPendingHandoff();
            }
            return;
          }

          // 1. Account ownership check: never upload, prefill, or send across accounts.
          if (getCachedCloudDisklessMode()) {
            const currentUserId = extractUserIdFromSwrIdentity(getPrivateSwrIdentity());
            const match = evaluateHandoffAccountMatch(record, currentUserId);
            if (match === 'pending') return;
            if (match === 'mismatch') {
              await deleteLandingHomeHandoff(homeHandoffId);
              replaceGameUrl(withoutSuperAgentPromptLink(url.href));
              return;
            }
          }

          // 2. If the homepage specified a model, wait for the Studio model catalog before deciding auto-send.
          if (record.model && !agentsLoaded) return;

          let canAutoSend = true;
          if (record.model) {
            const wanted = record.model.trim().toLowerCase();
            const currentAgent = agents.find(item => item.id === selection.engine);
            const matched = currentAgent?.models?.find(
              model => model.id.toLowerCase() === wanted || model.label.toLowerCase() === wanted,
            );
            if (matched) {
              setSelection(prev => (prev.model === matched.id ? prev : { ...prev, model: matched.id }));
            } else {
              // Model not available in Studio: prefill for user confirmation instead of auto-sending.
              canAutoSend = false;
            }
          }

          // 3. Upload attachments; if any file fails to upload, stop and let the user review/send manually.
          const { attachments: uploadedAttachments, failedCount } = await uploadHandoffFiles(record.files);
          if (failedCount > 0) {
            canAutoSend = false;
          }

          const payload = buildLandingHomeHandoffPayload(record, uploadedAttachments, { autoSend: canAutoSend });
          holdSuperAgentHandoff(payload);
          await deleteLandingHomeHandoff(homeHandoffId);
          replaceGameUrl(withoutSuperAgentPromptLink(url.href));
          if (routedChatIdRef.current) onChatIdChange(null, true, payload.mode ?? null);
          else applyPendingHandoff();
        } finally {
          if (consumingLandingHandoffRef.current === homeHandoffId) {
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
  }, [active, agents, agentsLoaded, chatId, cloudAccountEpoch, cloudGuest, onChatIdChange, applyPendingHandoff, routedChatIdRef, selection.engine, setSelection]);
}
