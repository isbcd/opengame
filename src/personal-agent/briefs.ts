/**
 * Extensible proactive brief generator ("For you" feed) with locale-aware
 * titles, descriptions, and auto-send creative spark prompts so clicking
 * "Start in Dialog" never hijacks non-English conversations into English.
 */
import type {
  ManagedSessionSummary,
  PersonalAgentBriefItem,
  PersonalAgentMemoryItem,
  PersonalAgentScheduledTask,
} from '../../shared/personal-agent.ts';

export type BriefGenerationInput = {
  sessions: readonly ManagedSessionSummary[];
  memories: readonly PersonalAgentMemoryItem[];
  schedules: readonly PersonalAgentScheduledTask[];
  dismissedIds: readonly string[];
  feedbackMap: Record<string, 'up' | 'down'>;
  locale?: string;
  hasChineseContext?: boolean;
  now?: Date;
};

type BriefLang = 'en' | 'zh' | 'ja' | 'ko' | 'de' | 'fr' | 'ru' | 'es' | 'pt' | 'it' | 'tr';

export function resolvePersonalAgentLang(locale?: string, fallbackCjk = false): BriefLang {
  const clean = (locale ?? '').split(',')[0]?.trim().toLowerCase() ?? '';
  if (clean.startsWith('zh')) return 'zh';
  if (clean.startsWith('ja')) return 'ja';
  if (clean.startsWith('ko')) return 'ko';
  if (clean.startsWith('de')) return 'de';
  if (clean.startsWith('fr')) return 'fr';
  if (clean.startsWith('ru')) return 'ru';
  if (clean.startsWith('es')) return 'es';
  if (clean.startsWith('pt')) return 'pt';
  if (clean.startsWith('it')) return 'it';
  if (clean.startsWith('tr')) return 'tr';
  if (clean.startsWith('en')) return 'en';
  return fallbackCjk ? 'zh' : 'en';
}

const SPARK_DEFAULTS: Record<BriefLang, {
  defaultPrompt: string;
  focusPrompt: (focus: string) => string;
  defaultTitle: string;
  focusTitle: string;
  defaultBody: string;
  focusBody: (focus: string) => string;
  scheduleTitle: string;
  scheduleBody: string;
}> = {
  en: {
    defaultPrompt: 'Create a cozy pixel-art arcade game concept with a matching launch poster',
    focusPrompt: (focus) => `Suggest three polish ideas and a teaser plan for: ${focus}`,
    defaultTitle: 'Try a fresh creative sprint',
    focusTitle: 'Fresh angles for your current focus',
    defaultBody: 'Ask me to kick off a game prototype, launch teaser video, or brand poster in the background while we keep chatting.',
    focusBody: (focus) => `Based on "${focus}", I can draft quick variations, generate promo visuals, or spin up a fresh Work Agent prototype.`,
    scheduleTitle: 'Let me check in on a schedule',
    scheduleBody: 'Set a daily creative digest or weekly inspiration routine so I proactively summarize your Work Agents and bring fresh ideas.',
  },
  zh: {
    defaultPrompt: '帮我构思一款温馨像素风街机小游戏，并搭配生成一张首发宣传海报',
    focusPrompt: (focus) => `围绕「${focus}」帮我想三个打磨优化点子和一个预热宣传方案`,
    defaultTitle: '开启一次新的创意冲刺',
    focusTitle: '围绕你当前目标的新灵感',
    defaultBody: '可以直接让我后台并行做游戏原型、宣传短视频或品牌海报，同时我们继续聊天推进。',
    focusBody: (focus) => `结合你正在推进的「${focus}」，我可以帮你快速出几版延展方案、生成宣传视觉或新建原型任务。`,
    scheduleTitle: '设置定期跟进与汇总',
    scheduleBody: '配置每日创作简报或每周灵感提醒，让我主动为你汇总后台任务进度与下一步建议。',
  },
  ja: {
    defaultPrompt: '温かみのあるピクセルアート風アーケードゲームの企画と告知ポスターを作成して',
    focusPrompt: (focus) => `「${focus}」に向けた3つのブラッシュアップ案とティザー計画を提案して`,
    defaultTitle: '新しいクリエイティブを試す',
    focusTitle: '現在のフォーカスに向けた新提案',
    defaultBody: '会話を続けながら、バックグラウンドでゲーム試作や紹介動画、ブランドポスターを作成できます。',
    focusBody: (focus) => `「${focus}」に合わせて、バリエーション案やプロモ画像、新しいプロトタイプを作成できます。`,
    scheduleTitle: '定期フォローアップを設定',
    scheduleBody: '毎日の進捗ダイジェストや週次のインスピレーションを設定して、タスク状況を自動でまとめます。',
  },
  ko: {
    defaultPrompt: '아늑한 픽셀아트 아케이드 게임 콘셉트와 런칭 포스터를 함께 만들어 줘',
    focusPrompt: (focus) => `"${focus}"에 대한 세 가지 개선 아이디어와 티저 계획을 제안해 줘`,
    defaultTitle: '새로운 크리에이티브 스프린트 시작',
    focusTitle: '현재 목표를 위한 새로운 아이디어',
    defaultBody: '대화를 이어가는 동안 백그라운드에서 게임 프로토타입, 티저 영상, 브랜드 포스터를 제작해 보세요.',
    focusBody: (focus) => `"${focus}"을(를) 바탕으로 빠른 변형 시안, 프로모션 비주얼 또는 새 프로토타입을 만들 수 있습니다.`,
    scheduleTitle: '정기 팔로업 루틴 설정',
    scheduleBody: '일일 요약이나 주간 아이디어 루틴을 설정하면 작업 진행 상황을 능동적으로 정리해 드립니다.',
  },
  de: {
    defaultPrompt: 'Entwirf ein gemütliches Pixel-Art-Arcade-Spielkonzept mit passendem Launch-Poster',
    focusPrompt: (focus) => `Schlage drei Feinschliff-Ideen und einen Teaser-Plan vor für: ${focus}`,
    defaultTitle: 'Starte einen neuen Kreativ-Sprint',
    focusTitle: 'Neue Impulse für deinen aktuellen Fokus',
    defaultBody: 'Starte im Hintergrund einen Spiel-Prototyp, ein Teaser-Video oder ein Markenposter, während wir weiterchatten.',
    focusBody: (focus) => `Basierend auf „${focus}“ kann ich Varianten entwerfen, Promo-Visuals erstellen oder einen neuen Prototyp starten.`,
    scheduleTitle: 'Regelmäßige Check-ins einrichten',
    scheduleBody: 'Richte eine tägliche Zusammenfassung oder wöchentliche Inspiration ein.',
  },
  fr: {
    defaultPrompt: 'Crée un concept de jeu d’arcade pixel-art chaleureux avec son affiche de lancement',
    focusPrompt: (focus) => `Propose trois idées d’amélioration et un plan teaser pour : ${focus}`,
    defaultTitle: 'Lancer un nouveau sprint créatif',
    focusTitle: 'Nouvelles pistes pour votre objectif actuel',
    defaultBody: 'Lancez un prototype de jeu, une vidéo teaser ou une affiche en arrière-plan tout en continuant à discuter.',
    focusBody: (focus) => `À partir de « ${focus} », je peux proposer des variantes, des visuels promo ou un nouveau prototype.`,
    scheduleTitle: 'Planifier un suivi régulier',
    scheduleBody: 'Configurez un résumé quotidien ou une routine hebdomadaire d’idées créatives.',
  },
  ru: {
    defaultPrompt: 'Создай концепт уютной пиксельной аркадной игры и постер для запуска',
    focusPrompt: (focus) => `Предложи три идеи доработки и план тизера для: ${focus}`,
    defaultTitle: 'Новый творческий спринт',
    focusTitle: 'Свежие идеи для вашей текущей цели',
    defaultBody: 'Запустите прототип игры, тизер-видео или постер в фоне, пока мы продолжаем общаться.',
    focusBody: (focus) => `На основе «${focus}» я могу подготовить варианты, промо-визуал или новый прототип.`,
    scheduleTitle: 'Настроить регулярные сводки',
    scheduleBody: 'Включите ежедневный дайджест проектов или еженедельную подборку идей.',
  },
  es: {
    defaultPrompt: 'Crea un concepto de juego arcade pixel-art acogedor con su póster de lanzamiento',
    focusPrompt: (focus) => `Sugiere tres ideas de mejora y un plan de avance para: ${focus}`,
    defaultTitle: 'Prueba un nuevo sprint creativo',
    focusTitle: 'Nuevos enfoques para tu objetivo actual',
    defaultBody: 'Inicia un prototipo de juego, un video teaser o un póster en segundo plano mientras seguimos conversando.',
    focusBody: (focus) => `Según "${focus}", puedo crear variaciones rápidas, visuales promocionales o un nuevo prototipo.`,
    scheduleTitle: 'Configura seguimientos periódicos',
    scheduleBody: 'Programa un resumen diario o inspiración semanal para seguir tus proyectos.',
  },
  pt: {
    defaultPrompt: 'Crie um conceito aconchegante de jogo arcade em pixel art com um pôster de lançamento',
    focusPrompt: (focus) => `Sugira três ideias de refinamento e um plano de teaser para: ${focus}`,
    defaultTitle: 'Comece um novo sprint criativo',
    focusTitle: 'Novos ângulos para o seu foco atual',
    defaultBody: 'Inicie um protótipo de jogo, vídeo teaser ou pôster em segundo plano enquanto continuamos conversando.',
    focusBody: (focus) => `Com base em "${focus}", posso criar variações, visuais promocionais ou um novo protótipo.`,
    scheduleTitle: 'Configure acompanhamentos periódicos',
    scheduleBody: 'Defina um resumo diário ou rotina semanal de inspiração para seus projetos.',
  },
  it: {
    defaultPrompt: 'Crea un concept di gioco arcade pixel-art accogliente con relativo poster di lancio',
    focusPrompt: (focus) => `Suggerisci tre idee di rifinitura e un piano teaser per: ${focus}`,
    defaultTitle: 'Prova un nuovo sprint creativo',
    focusTitle: 'Nuovi spunti per il tuo obiettivo attuale',
    defaultBody: 'Avvia in background un prototipo di gioco, un video teaser o un poster mentre continuiamo a chattare.',
    focusBody: (focus) => `In base a "${focus}", posso preparare varianti rapide, visual promo o un nuovo prototipo.`,
    scheduleTitle: 'Imposta un aggiornamento periodico',
    scheduleBody: 'Configura un riepilogo giornaliero o spunti settimanali sui tuoi progetti.',
  },
  tr: {
    defaultPrompt: 'Sıcak bir piksel sanat atari oyunu konsepti ve uyumlu bir lansman posteri oluştur',
    focusPrompt: (focus) => `Şunun için üç geliştirme fikri ve tanıtım planı öner: ${focus}`,
    defaultTitle: 'Yeni bir yaratıcı sprint başlat',
    focusTitle: 'Mevcut odağınız için yeni fikirler',
    defaultBody: 'Sohbete devam ederken arka planda bir oyun prototipi, tanıtım videosu veya poster başlatın.',
    focusBody: (focus) => `"${focus}" doğrultusunda hızlı varyasyonlar, tanıtım görselleri veya yeni bir prototip hazırlayabilirim.`,
    scheduleTitle: 'Düzenli takip planla',
    scheduleBody: 'Projelerinizi özetlemem için günlük özet veya haftalık ilham rutini ayarlayın.',
  },
};

export function generateProactiveBriefs(input: BriefGenerationInput): PersonalAgentBriefItem[] {
  const dismissed = new Set(input.dismissedIds);
  const items: PersonalAgentBriefItem[] = [];
  const cjkFallback = Boolean(input.hasChineseContext)
    || input.memories.some((m) => /[\u4e00-\u9fff]/.test(m.content));
  const lang = resolvePersonalAgentLang(input.locale, cjkFallback);
  const isZh = lang === 'zh';
  const copy = SPARK_DEFAULTS[lang];

  const pushIfVisible = (item: Omit<PersonalAgentBriefItem, 'feedback'>) => {
    if (dismissed.has(item.id)) return;
    items.push({
      ...item,
      feedback: input.feedbackMap[item.id] ?? null,
    });
  };

  // 1. Work Agent sessions awaiting approval take highest priority.
  for (const s of input.sessions) {
    if (s.pendingApprovalCount > 0) {
      pushIfVisible({
        id: `brief-approval-${s.chatId}`,
        kind: 'approval',
        title: isZh ? `待你确认下一步：${s.title}` : `Approve next step for ${s.title}`,
        body: s.previewText
          ? (isZh ? `${s.pendingApprovalCount} 项待确认：${s.previewText}` : `${s.pendingApprovalCount} approval waiting: ${s.previewText}`)
          : (isZh ? `该创作会话有 ${s.pendingApprovalCount} 项操作等待确认后继续。` : `This Work Agent session has ${s.pendingApprovalCount} pending approval before it can continue.`),
        badge: 'Needs your approval',
        timestampLabel: isZh ? '刚刚' : 'Now',
        chatId: s.chatId,
        actionLabel: 'Approve',
        actionKind: 'approve',
      });
    }
  }

  // 2. Finished Work Agent projects ready to publish as a live shareable link.
  const publishable = input.sessions.filter(
    (s) => s.state === 'idle' && s.latestProjectKind && s.latestProjectId && s.pendingApprovalCount === 0,
  );
  for (const s of publishable.slice(0, 2)) {
    pushIfVisible({
      id: `brief-publish-${s.chatId}`,
      kind: 'publish_ready',
      title: isZh ? `将「${s.title}」发布为在线链接` : `Share "${s.title}" live`,
      body: s.previewText
        ? (isZh ? `该 ${s.latestProjectKind} 项目已就绪。${s.previewText}` : `This ${s.latestProjectKind} project looks ready. ${s.previewText}`)
        : (isZh ? `一键将这个 ${s.latestProjectKind} 项目生成公开可分享的在线链接。` : `Turn your latest ${s.latestProjectKind} project into a live shareable link in one click.`),
      badge: 'Ready to share',
      timestampLabel: isZh ? '最近' : 'Recent',
      chatId: s.chatId,
      actionLabel: 'Publish live',
      actionKind: 'deploy',
    });
  }

  // 3. Idle Work Agent draft follow-up.
  const idleDrafts = input.sessions.filter(
    (s) => s.state === 'idle' && s.pendingApprovalCount === 0 && !publishable.slice(0, 2).some((p) => p.chatId === s.chatId),
  );
  if (idleDrafts[0]) {
    const d = idleDrafts[0];
    pushIfVisible({
      id: `brief-draft-${d.chatId}`,
      kind: 'draft_followup',
      title: isZh ? `继续推进「${d.title}」` : `Pick up "${d.title}"`,
      body: d.previewText || (isZh ? '回到该创作会话查看细节，或直接让我后台继续完善。' : 'Jump back into this Work Agent session or ask me to continue it in the background.'),
      badge: 'Draft',
      timestampLabel: isZh ? '已保存' : 'Saved',
      chatId: d.chatId,
      actionLabel: 'Open',
      actionKind: 'open',
    });
  }

  // 4. Memory-personalized creative spark (localized so autoSend stays in the user's language).
  const focusNote = input.memories.find((m) => m.key === 'current_focus' || m.scope === 'working_memory');
  const sparkPrompt = focusNote
    ? copy.focusPrompt(focusNote.content)
    : copy.defaultPrompt;
  pushIfVisible({
    id: focusNote ? `brief-spark-${focusNote.id}` : 'brief-spark-default',
    kind: 'creative_spark',
    title: focusNote ? copy.focusTitle : copy.defaultTitle,
    body: focusNote ? copy.focusBody(focusNote.content) : copy.defaultBody,
    badge: 'Creative spark',
    timestampLabel: isZh ? '为你精选' : 'Picked for you',
    actionLabel: 'Start in Dialog',
    actionKind: 'chat_prompt',
    actionPrompt: sparkPrompt,
  });

  // 5. Invite user to set up their first recurring follow-up routine.
  if (input.schedules.length === 0) {
    pushIfVisible({
      id: 'brief-schedule-intro',
      kind: 'creative_spark',
      title: copy.scheduleTitle,
      body: copy.scheduleBody,
      badge: 'Routine',
      timestampLabel: isZh ? '小贴士' : 'Tip',
      actionLabel: 'New follow-up',
      actionKind: 'create_schedule',
    });
  }

  return items;
}
