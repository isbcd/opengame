import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PILOT_AGENT_ID, PILOT_RUNTIME_ID, type AgentRuntimeInfo } from '../../../shared/agent-runtimes';
import type { useToast } from '../hooks/useToast';
import { useI18n } from '../i18n/I18n';
import type { AgentSelection, DraftStudio } from './ConversationStream';
import type { SuperAgentCreationModeId } from './ModeResourceShowcase';
import { resolvePromptModel } from './promptDraft';
import type { SuperAgentDraftSeed } from './optimisticHandoff';
import { usePromptClaim } from './usePromptClaim';

export function useWorkspacePrompt({
  active, homeVisit, chatId, requestedMode, studio, reset, composerScopeKey,
  isCloudOnly, availableRuntimes, runtimesLoading, cloudGuest, showToast, onChatIdChange, onApply,
}: {
  active: boolean;
  homeVisit?: number;
  chatId: string | null;
  requestedMode: SuperAgentCreationModeId | null;
  studio: DraftStudio | null;
  reset: boolean;
  composerScopeKey: number;
  isCloudOnly: boolean;
  availableRuntimes: AgentRuntimeInfo[];
  runtimesLoading: boolean;
  cloudGuest: boolean;
  showToast: ReturnType<typeof useToast>['showToast'];
  onChatIdChange: (id: string | null, replace?: boolean, mode?: SuperAgentCreationModeId | null) => void;
  onApply: (link: Pick<SuperAgentDraftSeed, 'text' | 'mode' | 'designModule'>) => void;
}) {
  const { t } = useI18n();
  const applyLink = useEffectEvent(onApply);
  const [baseSelection, setSelection] = useState<AgentSelection>(() =>
    isCloudOnly
      ? { runtimeId: PILOT_RUNTIME_ID, engine: PILOT_AGENT_ID, model: 'default', reasoning: 'default' }
      : { engine: 'antigravity', model: 'default', reasoning: 'default' },
  );
  const { claimed, cancel: cancelPrompt, restore: restorePrompt, edit: editPrompt, pick: pickPromptModel } =
    usePromptClaim(active, homeVisit, chatId, requestedMode);
  const [appliedLink, setAppliedLink] = useState<{ visit: string; scope: number; studio: DraftStudio | null } | null>(null);
  const promptDraft = claimed && active && !chatId && !reset && appliedLink?.visit === claimed.visitId
    && (appliedLink.scope === composerScopeKey || (studio && appliedLink.studio === studio)) ? claimed.draft : null;
  const pilotDirectory = availableRuntimes.find(runtime => runtime.id === PILOT_RUNTIME_ID && runtime.status === 'online');
  const linkedModel = useMemo(() => resolvePromptModel(promptDraft?.model, pilotDirectory, cloudGuest),
    [promptDraft?.model, pilotDirectory, cloudGuest]);
  // Overlay the selection only for this draft. The ordinary default and last pick
  // can finish loading underneath it without affecting the picker or the turn.
  const selection = useMemo(() => linkedModel
    ? { ...baseSelection, runtimeId: PILOT_RUNTIME_ID, engine: PILOT_AGENT_ID, model: linkedModel.id }
    : baseSelection, [baseSelection, linkedModel]);
  const warnedDraft = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!promptDraft?.model || runtimesLoading || (linkedModel && !linkedModel.fallback)) return;
    if (warnedDraft.current !== claimed?.visitId) {
      warnedDraft.current = claimed?.visitId;
      showToast(t('The selected model isn’t available. Using the default model instead.'), 'info', 'feedback');
    }
    // Without an eligible Pilot model, return control to the ordinary runtime picker.
    pickPromptModel(linkedModel?.id);
  }, [promptDraft, linkedModel, runtimesLoading, showToast, t, pickPromptModel, claimed]);

  // Keep the URL payload local to this visit, including the transition out of
  // a routed conversation. Internal handoffs alone use the shared send queue.
  useLayoutEffect(() => {
    if (!claimed) return;
    if (appliedLink?.visit === claimed.visitId) {
      if (chatId || reset) cancelPrompt();
      return;
    }
    if (!active) return;
    if (chatId) {
      onChatIdChange(null, true, claimed.link?.mode ?? null);
      return;
    }
    setAppliedLink({ visit: claimed.visitId, scope: composerScopeKey, studio });
    if (claimed.link) {
      applyLink(claimed.link);
      showToast(t('Loaded into Super Agent'), 'info', 'feedback');
    }
  }, [claimed, appliedLink, chatId, reset, cancelPrompt, active, onChatIdChange, composerScopeKey, studio, showToast, t]);

  return { selection, setSelection, promptDraft, linkedModel, cancelPrompt, restorePrompt, editPrompt, pickPromptModel };
}
