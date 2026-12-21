/**
 * Pure narrative synthesizer for the "About you" Memory Digest card.
 *
 * Converts structured white-box memories and recent Work Agent sessions into
 * a warm, locale-aware human-readable paragraph instead of raw key=value dumps.
 */
import {
  DEFAULT_PERSONAL_AGENT_NAME,
  type ManagedSessionSummary,
  type PersonalAgentMemoryItem,
  type PersonalAgentProfile,
} from '../../shared/personal-agent.ts';
import { resolvePersonalAgentLang } from './briefs.ts';

export function buildMemoryDigest(
  memories: readonly PersonalAgentMemoryItem[],
  sessions: readonly ManagedSessionSummary[],
  profile: Pick<PersonalAgentProfile, 'name'>,
  opts?: { locale?: string; hasChineseContext?: boolean },
): string {
  const profileNotes = memories.filter((m) => m.scope === 'user_profile');
  const workingNotes = memories.filter((m) => m.scope === 'working_memory');
  const activeTitles = sessions
    .slice(0, 3)
    .map((s) => s.title.trim())
    .filter(Boolean);
  const cjkFallback = Boolean(opts?.hasChineseContext)
    || memories.some((m) => /[\u4e00-\u9fff]/.test(m.content));
  const lang = resolvePersonalAgentLang(opts?.locale, cjkFallback);
  const name = profile.name || DEFAULT_PERSONAL_AGENT_NAME;

  if (profileNotes.length === 0 && workingNotes.length === 0 && activeTitles.length === 0) {
    if (lang === 'zh') {
      return `${name} 正在逐步了解你的创作习惯。平时像聊天一样提到你的风格偏好、目标或正在做的项目，我会自动记住重点。`;
    }
    return `${name} is still getting to know you. Chat naturally about your style, goals, or creative projects and I'll automatically remember what matters most.`;
  }

  if (lang === 'zh') {
    const parts: string[] = [];
    if (profileNotes.length > 0) {
      const snippets = profileNotes.slice(0, 3).map((m) => m.content.trim()).filter(Boolean);
      if (snippets.length > 0) {
        parts.push(`从我们的交流中，我记下了你的偏好：${snippets.join('；')}。`);
      }
    }
    if (workingNotes.length > 0) {
      const focus = workingNotes.slice(0, 2).map((m) => m.content.trim()).filter(Boolean);
      if (focus.length > 0) {
        parts.push(`你目前关注的重点是：${focus.join('、')}。`);
      }
    }
    if (activeTitles.length > 0) {
      const list = activeTitles.map((t) => `「${t}」`).join('、');
      parts.push(`近期你在创作会话中推进了 ${list}。`);
    }
    return parts.join('');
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
