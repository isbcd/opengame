import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import type { LocalAgent } from '../../../shared/local-agents';
import type { SuperAgentResourceAttachment } from '../../../shared/super-agent';
import { currentGameUrl, replaceGameUrl } from '../gameHostBoundary/chrome';
import { holdSuperAgentHandoff } from '../motion/superAgentHandoff';
import type { AgentSelection } from './ConversationStream';
import type { SuperAgentCreationModeId } from './ModeResourceShowcase';
import {
  buildLandingHomeHandoffPayload,
  consumeLandingHomeHandoff,
  peekLandingHomeHandoffId,
} from './landingHomeHandoff';
import { readSuperAgentPromptLink, withoutSuperAgentPromptLink } from './superAgentPromptLink';
import { uploadSuperAgentFile } from './superAgentClient';

interface LandingHomeHandoffOptions {
  active: boolean;
  agents: readonly LocalAgent[];
  chatId: string | null;
  cloudGuest: boolean;
  selection: AgentSelection;
  routedChatIdRef: { current: string | null };
  setSelection: Dispatch<SetStateAction<AgentSelection>>;
  onChatIdChange: (id: string | null, replace?: boolean, mode?: SuperAgentCreationModeId | null) => void;
  applyPendingHandoff: () => void;
}

async function uploadHandoffFiles(files: File[]): Promise<SuperAgentResourceAttachment[]> {
  if (files.length === 0) return [];
  const results = await Promise.allSettled(files.map(file => uploadSuperAgentFile(file)));
  return results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : []);
}

export function useLandingHomeHandoff({
  active,
  agents,
  chatId,
  cloudGuest,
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
      replaceGameUrl(withoutSuperAgentPromptLink(url.href));
      void (async () => {
        try {
          const record = await consumeLandingHomeHandoff(homeHandoffId);
          if (!record) {
            if (fallbackLink) {
              holdSuperAgentHandoff(fallbackLink);
              if (routedChatIdRef.current) onChatIdChange(null, true, fallbackLink.mode ?? null);
              else applyPendingHandoff();
            }
            return;
          }
          const uploadedAttachments = await uploadHandoffFiles(record.files);
          if (record.model) {
            const wanted = record.model.trim().toLowerCase();
            const currentAgent = agents.find(item => item.id === selection.engine);
            const matched = currentAgent?.models?.find(
              model => model.id.toLowerCase() === wanted || model.label.toLowerCase() === wanted,
            );
            if (matched) {
              setSelection(prev => (prev.model === matched.id ? prev : { ...prev, model: matched.id }));
            }
          }
          const payload = buildLandingHomeHandoffPayload(record, uploadedAttachments);
          holdSuperAgentHandoff(payload);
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
  }, [active, agents, chatId, cloudGuest, onChatIdChange, applyPendingHandoff, routedChatIdRef, selection.engine, setSelection]);
}
