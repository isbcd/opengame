import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';

/**
 * `/agent?prompt=…[&mode=game]` opens a new Super Agent chat with the
 * prompt filled into the composer. It is never sent automatically: the user
 * reviews it and presses send. External Agents use this to hand a task (for
 * example a game Remix from an Open Design Cloud share) to Super Agent.
 */
export const SUPER_AGENT_PROMPT_PARAMS = ['prompt', 'mode', 'model', 'source', 'new_session', 'auto_send'] as const;
const MAX_PROMPT = 8000;
const MODES = new Set<NonNullable<SuperAgentHandoffPayload['mode']>>(['game', 'website', 'motion', 'deck', 'image', 'media', 'audio']);

export type PromptLink = SuperAgentHandoffPayload & { model?: string; source?: 'landing_home' };

export function readSuperAgentPromptLink(search: string): PromptLink | null {
  const params = new URLSearchParams(search);
  const prompt = params.get('prompt')?.trim();
  if (!prompt) return null;
  const mode = params.get('mode') as SuperAgentHandoffPayload['mode'] | null;
  const model = params.get('model')?.trim();
  // Neither new_session nor auto_send can create or dispatch a conversation.
  return {
    ...(model ? { model } : {}),
    ...(params.get('source') === 'landing_home' ? { source: 'landing_home' as const } : {}),
    prompt: prompt.slice(0, MAX_PROMPT),
    ...(mode && MODES.has(mode) ? { mode } : {}),
    newChat: true,
    autoSend: false,
  };
}

/** The same address without the one-shot prompt parameters. */
export function withoutSuperAgentPromptLink(href: string): string {
  const url = new URL(href);
  for (const key of SUPER_AGENT_PROMPT_PARAMS) url.searchParams.delete(key);
  return `${url.pathname}${url.search}${url.hash}`;
}
