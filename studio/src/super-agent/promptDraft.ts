import { CARRY_GUEST_SEND_DRAFT_KEY, STUDIO_LOGOUT_REVISION } from '../../../shared/draft-carry';
import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import { readStorage, writeStorage } from '../gameHostBoundary/storage';
import { getPrivateSwrIdentity, subscribePrivateStorageInvalidation } from '../motion/swrCache';
import { PILOT_AGENT_ID, type AgentRuntimeInfo } from '../../../shared/agent-runtimes';
import { generateId } from '../utils/generateId';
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
  if (exact) return { id: exact.id, fallback: false };
  if (fallback) return { id: fallback.id, fallback: true };
}

export type SavedPromptDraft = PromptDraft & { owner: string | null; revision: string | null };

function revision() {
  try { return readStorage('local', STUDIO_LOGOUT_REVISION); } catch {
    // fail-open: a mounted host binds the draft to its own account session instead.
    return null;
  }
}

export function stampPromptDraft({ id, model }: PromptDraft): SavedPromptDraft {
  return { id, model, owner: getPrivateSwrIdentity(), revision: revision() };
}

export function ownsPromptDraft(draft: SavedPromptDraft) {
  return typeof draft.id === 'string' && (!draft.model || typeof draft.model === 'string')
    && draft.revision === revision() && (draft.owner === null || draft.owner === getPrivateSwrIdentity());
}

export function clearPromptDraft(id?: string) {
  try {
    const raw = readStorage('session', CARRY_GUEST_SEND_DRAFT_KEY);
    const saved = raw && JSON.parse(raw)?.promptLink;
    if (saved && (!id || saved.id === id)) writeStorage('session', CARRY_GUEST_SEND_DRAFT_KEY, null);
  } catch {
    // fail-open: unreadable drafts are also rejected on restore.
  }
}

subscribePrivateStorageInvalidation(leaving => {
  if (leaving) clearPromptDraft();
});

// A shared receipt contains no prompt text. Serialize check-and-set across tabs,
// including two simultaneous visits that arrive before either editor mounts.
export async function claimPromptLink(link: SuperAgentHandoffPayload): Promise<string | null> {
  const id = generateId();
  try {
    const data = new TextEncoder().encode(JSON.stringify([link.prompt, link.mode, link.model]));
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data))).join('-');
    const key = 'om:agent-prompt-receipts';
    const claim = () => {
      const now = Date.now();
      const recent = (JSON.parse(readStorage('local', key) ?? '[]') as [string, number][])
        .filter(([, at]) => now - at < 30 * 60_000);
      if (recent.some(([value]) => value === digest)) return null;
      writeStorage('local', key, JSON.stringify([...recent.slice(-31), [digest, now]]));
      return id;
    };
    return navigator.locks ? await navigator.locks.request(key, claim) : claim();
  } catch {
    // fail-open: in a storage-restricted browser the user can still edit the link.
    return id;
  }
}
