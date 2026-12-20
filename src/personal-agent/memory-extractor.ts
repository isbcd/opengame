/**
 * Lightweight bilingual auto-memory extractor for Personal Agent.
 *
 * Silently extracts stable user preferences, identity details, and active
 * working goals from natural conversation so memory builds itself automatically
 * without forcing users to fill out manual forms.
 */
import type { PersonalAgentMemoryScope } from '../../shared/personal-agent.ts';

export type ExtractedMemoryCandidate = {
  scope: PersonalAgentMemoryScope;
  key: string;
  content: string;
};

function cleanFragment(raw: string): string {
  return raw
    .replace(/^[\s:：,，、\-—]+/, '')
    .replace(/[\s。.!！,，;；]+$/, '')
    .trim()
    .slice(0, 180);
}

const QUESTION_END_RE = /[?？]\s*$/;
const CREATION_VERB_RE = /\b(create|build|make|generate|design|render|write|deploy|publish|stop|approve|reject|inspect)\b|(创建|制作|生成|做个|做一个|帮我写|帮我做|设计|渲染|部署|发布|上线|停止|批准|查看会话)/i;

export function looksLikeTaskRequest(text: string): boolean {
  return CREATION_VERB_RE.test(text);
}

export function extractMemoriesFromMessage(text: string): ExtractedMemoryCandidate[] {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('/') || QUESTION_END_RE.test(trimmed)) return [];

  const found: ExtractedMemoryCandidate[] = [];
  const push = (scope: PersonalAgentMemoryScope, key: string, rawContent: string) => {
    const content = cleanFragment(rawContent);
    if (content.length < 2) return;
    if (found.some((item) => item.scope === scope && item.key === key)) return;
    found.push({ scope, key, content });
  };

  // Identity / addressing (ZH + EN)
  const zhName = /(?:叫我|称呼我|我叫)\s*([^\s，。,.;；!！]{1,24})/.exec(trimmed);
  if (zhName?.[1]) push('user_profile', 'name', zhName[1]);
  const enName = /\b(?:call me|my name is)\s+([A-Za-z0-9 _'-]{1,30})/i.exec(trimmed);
  if (enName?.[1]) push('user_profile', 'name', enName[1]);

  // Style / language / communication preferences (ZH + EN)
  const zhStyle = /(?:我喜欢|我偏好|我的偏好是|以后(?:请|都)?|请始终|尽量)\s*([^。.!！\n]{3,140})/.exec(trimmed);
  if (zhStyle?.[1]) push('user_profile', 'preference', zhStyle[1]);
  const enPref = /\b(?:i prefer|always reply|please always|keep replies)\s+([^.!\n]{3,140})/i.exec(trimmed);
  if (enPref?.[1]) push('user_profile', 'preference', enPref[1]);

  // Working focus / current goal (ZH + EN)
  const zhFocus = /(?:我在做|目前在做|最近在做|这周(?:重点|目标|主要)是?|当前目标是?)\s*([^。.!！\n]{3,140})/.exec(trimmed);
  if (zhFocus?.[1]) push('working_memory', 'current_focus', zhFocus[1]);
  const enFocus = /\b(?:i(?:'m| am) working on|my (?:current )?goal is|this week i(?:'m| am) focused on)\s+([^.!\n]{3,140})/i.exec(trimmed);
  if (enFocus?.[1]) push('working_memory', 'current_focus', enFocus[1]);

  return found;
}
