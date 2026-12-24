import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PILOT_AGENT_ID, PILOT_RUNTIME_ID, type AgentRuntimeInfo } from '../../../shared/agent-runtimes';
import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import { pickDefaultAgent } from '../../../shared/host-default-agent';
import type { LocalAgent } from '../../../shared/local-agents';
import type { SuperAgentEngine } from '../../../shared/super-agent';
import { useI18n } from '../i18n/I18n';
import { openAgentRuntimesSettings, useAgentRuntimes } from '../motion/useAgentRuntimes';
import { openAgentSettings, useLocalAgents } from '../motion/useLocalAgents';
import { useExternalAgentSetupAvailable } from '../utils/cloudFeatures';
import { useCloudAccountEpoch, useIsKnownCloudGuest } from '../utils/cloudRuntime';
import { loadLastCloudModel, saveLastCloudModel } from '../utils/superAgentPreferences';
import { AgentModelPicker, type EngineChoice } from './AgentModelPicker';
import type { AgentSelection } from './ConversationStream';
import { effectiveEngineForRuntime, preferredCloudModel } from './runtimeDefaultEngine';
import './superAgent.css';

export type LauncherAgentSelection = NonNullable<SuperAgentHandoffPayload['agentSelection']>;

export function StudioLauncherModelPicker({
  active,
  disabled,
  onSelectionChange,
  onGuestPick,
}: {
  active: boolean;
  disabled?: boolean;
  onSelectionChange: (selection: LauncherAgentSelection | null) => void;
  onGuestPick?: (entryId: string) => void;
}) {
  const { t } = useI18n();
  const cloudGuest = useIsKnownCloudGuest();
  const cloudAccountEpoch = useCloudAccountEpoch();
  const externalAgentSetup = useExternalAgentSetupAvailable();
  const isCloudOnly = !externalAgentSetup;

  const { data: runtimesDir, loading: runtimesLoading, refresh: refreshRuntimes } = useAgentRuntimes();
  const { data: agentDir } = useLocalAgents();
  const agents = useMemo(() => agentDir?.agents ?? [], [agentDir]);

  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<AgentSelection>(() =>
    isCloudOnly
      ? { runtimeId: PILOT_RUNTIME_ID, engine: PILOT_AGENT_ID, model: 'default', reasoning: 'default' }
      : { engine: 'antigravity', model: 'default', reasoning: 'default' },
  );
  const [browsingEngine, setBrowsingEngine] = useState<SuperAgentEngine>(selection.engine);
  const userPickedRef = useRef(false);
  const [lastCloudModel, setLastCloudModel] = useState<string | null | undefined>(undefined);
  const lastCloudModelRequestedRef = useRef(false);
  const lastCloudModelEpochRef = useRef(cloudAccountEpoch);

  const availableRuntimes = useMemo<AgentRuntimeInfo[]>(() => {
    if (runtimesDir?.runtimes) {
      return runtimesDir.runtimes.map(rt =>
        rt.kind === 'local-direct' && agents.length > 0
          ? {
              ...rt,
              agents,
              runnableAgentIds: agents.filter(a => a.installed && a.auth !== 'signed-out').map(a => a.id),
            }
          : rt,
      );
    }
    if (isCloudOnly && agents.length === 0) {
      return [
        {
          id: PILOT_RUNTIME_ID,
          kind: 'remote-service',
          name: 'Cloud',
          status: 'offline',
          agents: [
            {
              id: PILOT_AGENT_ID,
              label: 'Cloud',
              bin: PILOT_AGENT_ID,
              icon: 'cloud',
              website: '',
              installed: false,
              auth: 'unknown',
              models: [],
              supportsModelSwitch: true,
              supportsReasoning: false,
            },
          ],
          runnableAgentIds: [],
        },
      ];
    }
    return [];
  }, [runtimesDir, agents, isCloudOnly]);

  const pilotOnline = availableRuntimes.some(item => item.id === PILOT_RUNTIME_ID && item.status === 'online');

  useEffect(() => {
    if (lastCloudModelEpochRef.current === cloudAccountEpoch) return;
    lastCloudModelEpochRef.current = cloudAccountEpoch;
    lastCloudModelRequestedRef.current = false;
    userPickedRef.current = false;
    setLastCloudModel(undefined);
  }, [cloudAccountEpoch]);

  useEffect(() => {
    if (!active || !pilotOnline) return;
    if (cloudGuest) {
      setLastCloudModel(current => (current === undefined ? null : current));
      return;
    }
    if (lastCloudModelRequestedRef.current) return;
    lastCloudModelRequestedRef.current = true;
    let mounted = true;
    let settled = false;
    void loadLastCloudModel().then(value => {
      settled = true;
      if (!mounted) return;
      setLastCloudModel(current => (current === undefined || current === null ? value : current));
    });
    return () => {
      mounted = false;
      if (!settled) lastCloudModelRequestedRef.current = false;
    };
  }, [active, pilotOnline, cloudGuest, cloudAccountEpoch]);

  // Sync local-direct default agent when no cloud runtime overrides it.
  useEffect(() => {
    if (!agentDir || !agents.length || userPickedRef.current) return;
    const def = agentDir.default;
    if (def && agents.some(item => item.id === def.agent && item.installed && item.auth !== 'signed-out')) {
      setSelection(prev => (
        prev.runtimeId === PILOT_RUNTIME_ID
          ? prev
          : {
              ...prev,
              engine: def.agent,
              model: def.model?.trim() ? def.model : 'default',
              reasoning: def.reasoning?.trim() ? def.reasoning : 'default',
            }
      ));
      return;
    }
    const preferred = pickDefaultAgent(agents, null, null)?.agent;
    if (preferred) {
      setSelection(prev => (
        prev.runtimeId === PILOT_RUNTIME_ID || (prev.engine === preferred.id && prev.model === 'default')
          ? prev
          : { ...prev, engine: preferred.id, model: 'default', reasoning: 'default' }
      ));
    }
  }, [agentDir, agents]);

  // Resolve preferred online runtime + cloud model once runtimes load.
  useEffect(() => {
    if (!runtimesDir) return;
    const online = availableRuntimes.filter(item => item.status === 'online');
    if (!online.length) return;
    const engineFor = (runtime: AgentRuntimeInfo) => effectiveEngineForRuntime(
      runtime, selection.engine, agents, agentDir?.default ?? null, null, userPickedRef.current,
    );
    const current = selection.runtimeId ? online.find(item => item.id === selection.runtimeId) : undefined;
    if (current?.id === PILOT_RUNTIME_ID && !userPickedRef.current && lastCloudModel !== undefined) {
      const draftModel = preferredCloudModel(current, selection.engine, lastCloudModel);
      if (draftModel && selection.model !== draftModel) {
        setSelection(prev => ({ ...prev, model: draftModel }));
        return;
      }
    }
    if (current) {
      if (current.kind === 'local-direct') return;
      const corrected = engineFor(current);
      if (corrected && corrected !== selection.engine) {
        setSelection({ runtimeId: current.id, engine: corrected, model: 'default', reasoning: 'default' });
      }
      return;
    }
    const preferred =
      (runtimesDir.defaultRuntimeId && online.find(item => item.id === runtimesDir.defaultRuntimeId))
      ?? (!runtimesDir.localDirectAvailable ? online.find(item => item.runnableAgentIds.length > 0) ?? online[0] : undefined);
    if (!preferred) return;
    if (preferred.id === PILOT_RUNTIME_ID && lastCloudModel === undefined) return;
    const firstEngine = engineFor(preferred) ?? selection.engine;
    const cloudDefault = preferred.id === PILOT_RUNTIME_ID
      ? preferredCloudModel(preferred, firstEngine, lastCloudModel)
      : undefined;
    setSelection({
      runtimeId: preferred.id,
      engine: firstEngine,
      model: cloudDefault ?? 'default',
      reasoning: 'default',
    });
  }, [runtimesDir, availableRuntimes, selection.runtimeId, selection.engine, selection.model, agentDir, agents, lastCloudModel]);

  useEffect(() => {
    setBrowsingEngine(selection.engine);
  }, [selection.engine]);

  const activeRuntime = useMemo(() => {
    if (!availableRuntimes.length) return undefined;
    return (selection.runtimeId ? availableRuntimes.find(rt => rt.id === selection.runtimeId) : undefined)
      ?? availableRuntimes.find(rt => rt.id === runtimesDir?.defaultRuntimeId)
      ?? availableRuntimes.find(rt => rt.status === 'online')
      ?? availableRuntimes[0];
  }, [availableRuntimes, selection.runtimeId, runtimesDir?.defaultRuntimeId]);

  const effectiveAgents = useMemo<LocalAgent[]>(() => {
    if (activeRuntime && activeRuntime.agents.length > 0) return activeRuntime.agents;
    return agents;
  }, [activeRuntime, agents]);

  const activeAgent = useMemo(
    () => effectiveAgents.find(item => item.id === selection.engine),
    [effectiveAgents, selection.engine],
  );

  const runtimeOnline = activeRuntime ? activeRuntime.status === 'online' : agents.some(item => item.installed && item.auth !== 'signed-out');
  const cloud = activeRuntime?.kind === 'remote-service' || isCloudOnly;

  const engineChoices = useMemo<EngineChoice[]>(() => {
    if (cloud) {
      if (effectiveAgents.length === 0) {
        return [{
          id: PILOT_AGENT_ID as SuperAgentEngine,
          label: t('Cloud models'),
          agent: undefined,
          ready: false,
        }];
      }
      return effectiveAgents.map(agent => ({
        id: agent.id as SuperAgentEngine,
        label: agent.label,
        agent,
        ready: Boolean(runtimeOnline && agent.installed && agent.auth !== 'signed-out'),
      }));
    }
    const installed = effectiveAgents.filter(item => item.installed || item.id === selection.engine);
    const list = installed.length > 0
      ? installed
      : effectiveAgents.filter(item => item.id === 'codex' || item.id === 'claude');
    if (list.length === 0) {
      return [
        { id: 'codex', label: 'Codex', agent: undefined, ready: false },
        { id: 'claude', label: 'Claude Code', agent: undefined, ready: false },
      ];
    }
    return list.map(agent => ({
      id: agent.id as SuperAgentEngine,
      label: agent.label,
      agent,
      ready: Boolean(runtimeOnline && agent.installed && agent.auth !== 'signed-out'),
    }));
  }, [cloud, effectiveAgents, runtimeOnline, selection.engine, t]);

  const runnableCount = engineChoices.filter(item => item.ready).length;
  const noRunnableAgent = !cloud && Boolean(agentDir) && runnableCount === 0;

  useEffect(() => {
    if (!runtimesDir && !agentDir) {
      onSelectionChange(null);
      return;
    }
    onSelectionChange(selection);
  }, [runtimesDir, agentDir, selection, onSelectionChange]);

  const handleChangeSelection = useCallback((next: AgentSelection) => {
    userPickedRef.current = true;
    const isPilotPick = (next.runtimeId ?? selection.runtimeId) === PILOT_RUNTIME_ID && next.model !== 'default';
    if (isPilotPick && next.model !== lastCloudModel) {
      setLastCloudModel(next.model);
      saveLastCloudModel(next.model);
    }
    setSelection(next);
  }, [selection.runtimeId, lastCloudModel]);

  return (
    <AgentModelPicker
      studioId="super_agent"
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
      compact
      side="top"
      selection={selection}
      activeAgent={activeAgent}
      activeRuntime={activeRuntime}
      runtimes={availableRuntimes}
      runtimeOnline={runtimeOnline}
      runtimesLoading={runtimesLoading}
      onRefreshRuntimes={() => refreshRuntimes({ force: true })}
      engineChoices={engineChoices}
      onGuestPick={cloudGuest ? onGuestPick : undefined}
      noRunnableAgent={noRunnableAgent}
      browsingEngine={browsingEngine}
      inspectingEngine={null}
      onBrowseEngine={setBrowsingEngine}
      onChangeSelection={handleChangeSelection}
      onOpenRuntimeSettings={openAgentRuntimesSettings}
      onOpenAgentSettings={openAgentSettings}
    />
  );
}
