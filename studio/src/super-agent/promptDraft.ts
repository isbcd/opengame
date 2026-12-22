import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import { PILOT_AGENT_ID, type AgentRuntimeInfo } from '../../../shared/agent-runtimes';
import { generateId } from '../utils/generateId';
import { chatModelPreviews } from './chatModelPreviews';

export type PromptDraft = { id: string; model?: string; source?: SuperAgentHandoffPayload['source'] };

export function resolvePromptModel(requested: string | undefined, runtime: AgentRuntimeInfo | undefined, guest: boolean) {
  if (!requested || !runtime?.runnableAgentIds.includes(PILOT_AGENT_ID)) return;
  const agent = runtime.agents.find(item => item.id === PILOT_AGENT_ID);
  if (!agent?.models.length) return;
  const previews = chatModelPreviews(agent, guest);
  const allowed = agent.models.filter(model => !previews.some(row => row.id === model.id));
  const exact = allowed.find(model => model.id === requested);
  const fallback = allowed.find(model => model.default) ?? allowed[0];
  if (exact) return { id: exact.id, fallback: false };
  if (fallback) return { id: fallback.id, fallback: true };
}

// Browsers release Web Locks when a document closes. A draft reset releases
// the same lock explicitly, so an intentional repeat visit can start at once.
const localClaims = new Set<string>();

export async function claimPromptLink(link: SuperAgentHandoffPayload | string, signal: AbortSignal): Promise<string | null> {
  let id: string;
  try {
    if (typeof link === 'string') id = link;
    else {
      const data = new TextEncoder().encode(JSON.stringify([link.prompt, link.mode, link.model]));
      id = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data))).join('-');
    }
    if (signal.aborted) return null;
    if (!navigator.locks) {
      if (localClaims.has(id)) return null;
      localClaims.add(id);
      signal.addEventListener('abort', () => localClaims.delete(id), { once: true });
      return id;
    }
    const claim = Promise.withResolvers<string | null>();
    void navigator.locks.request('om:agent-prompt:' + id, { ifAvailable: true }, lock => {
      if (!lock || signal.aborted) return claim.resolve(null);
      claim.resolve(id);
      return new Promise<void>(release => signal.addEventListener('abort', () => release(), { once: true }));
    }).catch(claim.reject);
    return await claim.promise;
  } catch {
    // fail-open: a browser without secure context APIs still gets an editable draft.
    return signal.aborted ? null : generateId();
  }
}
