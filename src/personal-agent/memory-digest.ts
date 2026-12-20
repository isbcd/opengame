/**
 * Pure narrative synthesizer for the "About you" Memory Digest card.
 *
 * Converts structured white-box memories and recent Work Agent sessions into
 * a warm, human-readable paragraph instead of raw key=value dumps.
 */
import {
  DEFAULT_PERSONAL_AGENT_NAME,
  type ManagedSessionSummary,
  type PersonalAgentMemoryItem,
  type PersonalAgentProfile,
} from '../../shared/personal-agent.ts';

export function buildMemoryDigest(
  memories: readonly PersonalAgentMemoryItem[],
  sessions: readonly ManagedSessionSummary[],
  profile: Pick<PersonalAgentProfile, 'name'>,
): string {
  const profileNotes = memories.filter((m) => m.scope === 'user_profile');
  const workingNotes = memories.filter((m) => m.scope === 'working_memory');
  const activeTitles = sessions
    .slice(0, 3)
    .map((s) => s.title.trim())
    .filter(Boolean);

  if (profileNotes.length === 0 && workingNotes.length === 0 && activeTitles.length === 0) {
    return `${profile.name || DEFAULT_PERSONAL_AGENT_NAME} is still getting to know you. Chat naturally about your style, goals, or creative projects and I'll automatically remember what matters most.`;
  }

  const sentences: string[] = [];

  if (profileNotes.length > 0) {
    const snippets = profileNotes.slice(0, 3).map((m) => m.content.trim()).filter(Boolean);
    if (snippets.length > 0) {
      sentences.push(`From our conversations, I know that you ${snippets.length === 1 ? `noted: ${snippets[0]}` : `prefer ${snippets.join(', ')}`}.`);
    }
  }

  if (workingNotes.length > 0) {
    const focus = workingNotes.slice(0, 2).map((m) => m.content.trim()).filter(Boolean);
    if (focus.length > 0) {
      sentences.push(`Right now your focus includes ${focus.join(' and ')}.`);
    }
  }

  if (activeTitles.length > 0) {
    const list = activeTitles.length === 1
      ? `"${activeTitles[0]}"`
      : activeTitles.map((t) => `"${t}"`).join(', ');
    sentences.push(`Across your Work Agent sessions, you've recently been building ${list}.`);
  }

  return sentences.join(' ');
}
