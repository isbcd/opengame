import { PILOT_AGENT_ID, type AgentRuntimeInfo } from '../../../shared/agent-runtimes';
import { chatModelPreviews } from './chatModelPreviews';

export type PromptDraft = { id: string; model?: string };

export function resolvePromptModel(requested: string | undefined, runtime: AgentRuntimeInfo | undefined, guest: boolean) {
  if (!requested || !runtime?.runnableAgentIds.includes(PILOT_AGENT_ID)) return;
  const agent = runtime.agents.find(item => item.id === PILOT_AGENT_ID);
  if (!agent?.models.length) return;
  const previews = chatModelPreviews(agent, guest);
  const allowed = agent.models.filter(model => !previews.some(row => row.id === model.id));
  const exact = allowed.find(model => model.id === requested);
  const fallback = allowed.find(model => model.default) ?? allowed[0];
  if (exact || fallback) return { id: (exact ?? fallback).id, fallback: !exact };
}
