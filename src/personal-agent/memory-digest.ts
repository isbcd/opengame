/**
 * Pure narrative synthesizer for the "About you" Memory Digest card.
 *
 * Converts structured white-box memories and recent Work Agent sessions into
 * a warm, human-readable paragraph localized across all 11 supported locales
 * (`en/zh/ja/ko/de/fr/ru/es/pt/it/tr`).
 */
import {
  DEFAULT_PERSONAL_AGENT_NAME,
  type ManagedSessionSummary,
  type PersonalAgentMemoryItem,
  type PersonalAgentProfile,
} from '../../shared/personal-agent.ts';
import { resolvePersonalAgentLang, type BriefLang } from './briefs.ts';

type DigestCopy = {
  empty: (name: string) => string;
  preferences: (snippets: string[]) => string;
  focus: (items: string[]) => string;
  sessions: (titles: string[]) => string;
  joiner: string;
};

const DIGEST_COPY: Record<BriefLang, DigestCopy> = {
  en: {
    empty: (name) => `${name} is still getting to know you. Chat naturally about your style, goals, or creative projects and I'll automatically remember what matters most.`,
    preferences: (snippets) => `From our conversations, I know that you ${snippets.length === 1 ? `noted: ${snippets[0]}` : `prefer ${snippets.join(', ')}`}.`,
    focus: (items) => `Right now your focus includes ${items.join(' and ')}.`,
    sessions: (titles) => `Across your Work Agent sessions, you've recently been building ${titles.map((t) => `"${t}"`).join(', ')}.`,
    joiner: ' ',
  },
  zh: {
    empty: (name) => `${name} 正在逐步了解你的创作习惯。平时像聊天一样提到你的风格偏好、目标或正在做的项目，我会自动记住重点。`,
    preferences: (snippets) => `从我们的交流中，我记下了你的偏好：${snippets.join('；')}。`,
    focus: (items) => `你目前关注的重点是：${items.join('、')}。`,
    sessions: (titles) => `近期你在创作会话中推进了 ${titles.map((t) => `「${t}」`).join('、')}。`,
    joiner: '',
  },
  ja: {
    empty: (name) => `${name} はあなたの制作スタイルを学習中です。好みのテイストや目標、進行中のプロジェクトを気軽に話していただければ自動で記憶します。`,
    preferences: (snippets) => `これまでの会話から、あなたの好みとして「${snippets.join('」「')}」を記憶しています。`,
    focus: (items) => `現在の主なフォーカスは ${items.join('・')} です。`,
    sessions: (titles) => `最近のセッションでは ${titles.map((t) => `「${t}」`).join('、')} を進めています。`,
    joiner: '',
  },
  ko: {
    empty: (name) => `${name}가 아직 회원님의 작업 스타일을 알아가는 중입니다. 선호하는 스타일, 목표, 진행 중인 프로젝트를 자연스럽게 이야기해 주시면 중요한 내용을 자동으로 기억합니다.`,
    preferences: (snippets) => `대화 내용을 바탕으로 회원님의 선호 사항(${snippets.join(', ')})을 기억하고 있습니다.`,
    focus: (items) => `현재 집중하고 계신 주제는 ${items.join(', ')}입니다.`,
    sessions: (titles) => `최근 작업 세션에서는 ${titles.map((t) => `"${t}"`).join(', ')} 프로젝트를 진행했습니다.`,
    joiner: ' ',
  },
  de: {
    empty: (name) => `${name} lernt dich noch kennen. Sprich einfach über deinen Stil, deine Ziele oder Projekte – ich merke mir das Wichtigste automatisch.`,
    preferences: (snippets) => `Aus unseren Gesprächen weiß ich über deine Vorlieben: ${snippets.join(', ')}.`,
    focus: (items) => `Dein aktueller Fokus liegt auf ${items.join(' und ')}.`,
    sessions: (titles) => `In deinen letzten Sitzungen hast du an ${titles.map((t) => `„${t}“`).join(', ')} gearbeitet.`,
    joiner: ' ',
  },
  fr: {
    empty: (name) => `${name} apprend encore à vous connaître. Parlez naturellement de votre style, de vos objectifs ou de vos projets créatifs et je retiendrai l’essentiel automatiquement.`,
    preferences: (snippets) => `D’après nos échanges, j’ai retenu vos préférences : ${snippets.join(', ')}.`,
    focus: (items) => `En ce moment, votre priorité porte sur ${items.join(' et ')}.`,
    sessions: (titles) => `Dans vos sessions récentes, vous avez travaillé sur ${titles.map((t) => `« ${t} »`).join(', ')}.`,
    joiner: ' ',
  },
  ru: {
    empty: (name) => `${name} ещё знакомится с вашими предпочтениями. Рассказывайте о стиле, целях и проектах в обычном диалоге — я автоматически запомню главное.`,
    preferences: (snippets) => `Из наших бесед я запомнил ваши предпочтения: ${snippets.join(', ')}.`,
    focus: (items) => `Сейчас в центре вашего внимания: ${items.join(' и ')}.`,
    sessions: (titles) => `В недавних сессиях вы работали над ${titles.map((t) => `«${t}»`).join(', ')}.`,
    joiner: ' ',
  },
  es: {
    empty: (name) => `${name} todavía te está conociendo. Habla con naturalidad sobre tu estilo, objetivos o proyectos creativos y recordaré automáticamente lo más importante.`,
    preferences: (snippets) => `Por nuestras conversaciones, sé que prefieres: ${snippets.join(', ')}.`,
    focus: (items) => `Ahora mismo tu enfoque incluye ${items.join(' y ')}.`,
    sessions: (titles) => `En tus sesiones recientes has estado creando ${titles.map((t) => `"${t}"`).join(', ')}.`,
    joiner: ' ',
  },
  pt: {
    empty: (name) => `${name} ainda está conhecendo seu estilo. Converse naturalmente sobre suas preferências, metas ou projetos criativos e eu vou lembrar automaticamente do essencial.`,
    preferences: (snippets) => `Pelas nossas conversas, registrei suas preferências: ${snippets.join(', ')}.`,
    focus: (items) => `No momento, seu foco inclui ${items.join(' e ')}.`,
    sessions: (titles) => `Nas suas sessões recentes, você esteve trabalhando em ${titles.map((t) => `"${t}"`).join(', ')}.`,
    joiner: ' ',
  },
  it: {
    empty: (name) => `${name} ti sta ancora conoscendo. Parla liberamente del tuo stile, dei tuoi obiettivi o dei progetti creativi e ricorderò automaticamente ciò che conta di più.`,
    preferences: (snippets) => `Dalle nostre conversazioni ho memorizzato le tue preferenze: ${snippets.join(', ')}.`,
    focus: (items) => `Al momento il tuo focus include ${items.join(' e ')}.`,
    sessions: (titles) => `Nelle sessioni recenti hai lavorato su ${titles.map((t) => `"${t}"`).join(', ')}.`,
    joiner: ' ',
  },
  tr: {
    empty: (name) => `${name} sizi hâlâ tanıyor. Tarzınızdan, hedeflerinizden veya projelerinizden doğal bir şekilde bahsedin; önemli noktaları otomatik olarak hatırlarım.`,
    preferences: (snippets) => `Sohbetlerimizden tercihlerinizi not aldım: ${snippets.join(', ')}.`,
    focus: (items) => `Şu anki odağınız: ${items.join(' ve ')}.`,
    sessions: (titles) => `Son oturumlarınızda ${titles.map((t) => `"${t}"`).join(', ')} üzerinde çalıştınız.`,
    joiner: ' ',
  },
};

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
  const copy = DIGEST_COPY[lang];

  if (profileNotes.length === 0 && workingNotes.length === 0 && activeTitles.length === 0) {
    return copy.empty(name);
  }

  const parts: string[] = [];
  if (profileNotes.length > 0) {
    const snippets = profileNotes.slice(0, 3).map((m) => m.content.trim()).filter(Boolean);
    if (snippets.length > 0) parts.push(copy.preferences(snippets));
  }
  if (workingNotes.length > 0) {
    const focus = workingNotes.slice(0, 2).map((m) => m.content.trim()).filter(Boolean);
    if (focus.length > 0) parts.push(copy.focus(focus));
  }
  if (activeTitles.length > 0) {
    parts.push(copy.sessions(activeTitles));
  }

  return parts.join(copy.joiner);
}
