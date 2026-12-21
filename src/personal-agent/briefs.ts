/**
 * Extensible proactive brief generator ("For you" feed) with full 11-locale
 * localization across every brief kind (`approval`, `publish_ready`,
 * `draft_followup`, `creative_spark`, `schedule`), including badges,
 * timestamps, and action labels.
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

export type BriefLang = 'en' | 'zh' | 'ja' | 'ko' | 'de' | 'fr' | 'ru' | 'es' | 'pt' | 'it' | 'tr';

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

type BriefLocaleCopy = {
  // Approval brief
  approvalTitle: (title: string) => string;
  approvalBodyWithPreview: (count: number, preview: string) => string;
  approvalBodyDefault: (count: number) => string;
  approvalBadge: string;
  approvalTimestamp: string;
  approvalAction: string;
  // Publish-ready brief
  publishTitle: (title: string) => string;
  publishBodyWithPreview: (kind: string, preview: string) => string;
  publishBodyDefault: (kind: string) => string;
  publishBadge: string;
  publishTimestamp: string;
  publishAction: string;
  // Draft follow-up brief
  draftTitle: (title: string) => string;
  draftBodyDefault: string;
  draftBadge: string;
  draftTimestamp: string;
  draftAction: string;
  // Creative spark brief
  defaultPrompt: string;
  focusPrompt: (focus: string) => string;
  defaultTitle: string;
  focusTitle: string;
  defaultBody: string;
  focusBody: (focus: string) => string;
  sparkBadge: string;
  sparkTimestamp: string;
  sparkAction: string;
  // Schedule intro brief
  scheduleTitle: string;
  scheduleBody: string;
  scheduleBadge: string;
  scheduleTimestamp: string;
  scheduleAction: string;
};

const BRIEF_COPY: Record<BriefLang, BriefLocaleCopy> = {
  en: {
    approvalTitle: (title) => `Approve next step for ${title}`,
    approvalBodyWithPreview: (count, preview) => `${count} approval waiting: ${preview}`,
    approvalBodyDefault: (count) => `This Work Agent session has ${count} pending approval before it can continue.`,
    approvalBadge: 'Needs your approval',
    approvalTimestamp: 'Now',
    approvalAction: 'Approve',
    publishTitle: (title) => `Share "${title}" live`,
    publishBodyWithPreview: (kind, preview) => `This ${kind} project looks ready. ${preview}`,
    publishBodyDefault: (kind) => `Turn your latest ${kind} project into a live shareable link in one click.`,
    publishBadge: 'Ready to share',
    publishTimestamp: 'Recent',
    publishAction: 'Publish live',
    draftTitle: (title) => `Pick up "${title}"`,
    draftBodyDefault: 'Jump back into this Work Agent session or ask me to continue it in the background.',
    draftBadge: 'Draft',
    draftTimestamp: 'Saved',
    draftAction: 'Open',
    defaultPrompt: 'Create a cozy pixel-art arcade game concept with a matching launch poster',
    focusPrompt: (focus) => `Suggest three polish ideas and a teaser plan for: ${focus}`,
    defaultTitle: 'Try a fresh creative sprint',
    focusTitle: 'Fresh angles for your current focus',
    defaultBody: 'Ask me to kick off a game prototype, launch teaser video, or brand poster in the background while we keep chatting.',
    focusBody: (focus) => `Based on "${focus}", I can draft quick variations, generate promo visuals, or spin up a fresh Work Agent prototype.`,
    sparkBadge: 'Creative spark',
    sparkTimestamp: 'Picked for you',
    sparkAction: 'Start in Dialog',
    scheduleTitle: 'Let me check in on a schedule',
    scheduleBody: 'Set a daily creative digest or weekly inspiration routine so I proactively summarize your Work Agents and bring fresh ideas.',
    scheduleBadge: 'Routine',
    scheduleTimestamp: 'Tip',
    scheduleAction: 'New follow-up',
  },
  zh: {
    approvalTitle: (title) => `待你确认下一步：${title}`,
    approvalBodyWithPreview: (count, preview) => `${count} 项待确认：${preview}`,
    approvalBodyDefault: (count) => `该创作会话有 ${count} 项操作等待确认后继续。`,
    approvalBadge: '待确认',
    approvalTimestamp: '刚刚',
    approvalAction: '确认执行',
    publishTitle: (title) => `将「${title}」发布为在线链接`,
    publishBodyWithPreview: (kind, preview) => `该 ${kind} 项目已就绪。${preview}`,
    publishBodyDefault: (kind) => `一键将这个 ${kind} 项目生成公开可分享的在线链接。`,
    publishBadge: '可发布',
    publishTimestamp: '最近',
    publishAction: '立即发布',
    draftTitle: (title) => `继续推进「${title}」`,
    draftBodyDefault: '回到该创作会话查看细节，或直接让我后台继续完善。',
    draftBadge: '草稿',
    draftTimestamp: '已保存',
    draftAction: '打开',
    defaultPrompt: '帮我构思一款温馨像素风街机小游戏，并搭配生成一张首发宣传海报',
    focusPrompt: (focus) => `围绕「${focus}」帮我想三个打磨优化点子和一个预热宣传方案`,
    defaultTitle: '开启一次新的创意冲刺',
    focusTitle: '围绕你当前目标的新灵感',
    defaultBody: '可以直接让我后台并行做游戏原型、宣传短视频或品牌海报，同时我们继续聊天推进。',
    focusBody: (focus) => `结合你正在推进的「${focus}」，我可以帮你快速出几版延展方案、生成宣传视觉或新建原型任务。`,
    sparkBadge: '创意灵感',
    sparkTimestamp: '为你精选',
    sparkAction: '在对话中开始',
    scheduleTitle: '设置定期跟进与汇总',
    scheduleBody: '配置每日创作简报或每周灵感提醒，让我主动为你汇总后台任务进度与下一步建议。',
    scheduleBadge: '定期跟进',
    scheduleTimestamp: '小贴士',
    scheduleAction: '新建定期跟进',
  },
  ja: {
    approvalTitle: (title) => `次のステップを承認：${title}`,
    approvalBodyWithPreview: (count, preview) => `承認待ち ${count} 件：${preview}`,
    approvalBodyDefault: (count) => `このセッションでは続行前に ${count} 件の承認が必要です。`,
    approvalBadge: '承認が必要',
    approvalTimestamp: 'たった今',
    approvalAction: '承認する',
    publishTitle: (title) => `「${title}」をオンライン公開`,
    publishBodyWithPreview: (kind, preview) => `この ${kind} プロジェクトは公開準備が整っています。${preview}`,
    publishBodyDefault: (kind) => `最新の ${kind} プロジェクトをワンクリックで共有リンクとして公開できます。`,
    publishBadge: '公開準備完了',
    publishTimestamp: '最近',
    publishAction: '公開する',
    draftTitle: (title) => `「${title}」の続きを進める`,
    draftBodyDefault: 'このセッションに戻って確認するか、バックグラウンドでの続行を依頼できます。',
    draftBadge: '下書き',
    draftTimestamp: '保存済み',
    draftAction: '開く',
    defaultPrompt: '温かみのあるピクセルアート風アーケードゲームの企画と告知ポスターを作成して',
    focusPrompt: (focus) => `「${focus}」に向けた3つのブラッシュアップ案とティザー計画を提案して`,
    defaultTitle: '新しいクリエイティブを試す',
    focusTitle: '現在のフォーカスに向けた新提案',
    defaultBody: '会話を続けながら、バックグラウンドでゲーム試作や紹介動画、ブランドポスターを作成できます。',
    focusBody: (focus) => `「${focus}」に合わせて、バリエーション案やプロモ画像、新しいプロトタイプを作成できます。`,
    sparkBadge: 'クリエイティブ提案',
    sparkTimestamp: 'おすすめ',
    sparkAction: 'チャットで開始',
    scheduleTitle: '定期フォローアップを設定',
    scheduleBody: '毎日の進捗ダイジェストや週次のインスピレーションを設定して、タスク状況を自動でまとめます。',
    scheduleBadge: '定期ルーチン',
    scheduleTimestamp: 'ヒント',
    scheduleAction: 'フォローアップ作成',
  },
  ko: {
    approvalTitle: (title) => `다음 단계 승인 필요: ${title}`,
    approvalBodyWithPreview: (count, preview) => `승인 대기 ${count}건: ${preview}`,
    approvalBodyDefault: (count) => `이 세션은 계속하기 전에 ${count}건의 승인이 필요합니다.`,
    approvalBadge: '승인 필요',
    approvalTimestamp: '방금',
    approvalAction: '승인',
    publishTitle: (title) => `"${title}" 라이브 공유`,
    publishBodyWithPreview: (kind, preview) => `이 ${kind} 프로젝트가 준비되었습니다. ${preview}`,
    publishBodyDefault: (kind) => `최신 ${kind} 프로젝트를 한 번의 클릭으로 공유 링크로 게시해 보세요.`,
    publishBadge: '공유 준비됨',
    publishTimestamp: '최근',
    publishAction: '라이브 게시',
    draftTitle: (title) => `"${title}" 이어서 작업`,
    draftBodyDefault: '이 세션으로 돌아가거나 백그라운드에서 계속 진행하도록 요청하세요.',
    draftBadge: '초안',
    draftTimestamp: '저장됨',
    draftAction: '열기',
    defaultPrompt: '아늑한 픽셀아트 아케이드 게임 콘셉트와 런칭 포스터를 함께 만들어 줘',
    focusPrompt: (focus) => `"${focus}"에 대한 세 가지 개선 아이디어와 티저 계획을 제안해 줘`,
    defaultTitle: '새로운 크리에이티브 스프린트 시작',
    focusTitle: '현재 목표를 위한 새로운 아이디어',
    defaultBody: '대화를 이어가는 동안 백그라운드에서 게임 프로토타입, 티저 영상, 브랜드 포스터를 제작해 보세요.',
    focusBody: (focus) => `"${focus}"을(를) 바탕으로 빠른 변형 시안, 프로모션 비주얼 또는 새 프로토타입을 만들 수 있습니다.`,
    sparkBadge: '크리에이티브 아이디어',
    sparkTimestamp: '맞춤 추천',
    sparkAction: '대화에서 시작',
    scheduleTitle: '정기 팔로업 루틴 설정',
    scheduleBody: '일일 요약이나 주간 아이디어 루틴을 설정하면 작업 진행 상황을 능동적으로 정리해 드립니다.',
    scheduleBadge: '루틴',
    scheduleTimestamp: '팁',
    scheduleAction: '새 팔로업',
  },
  de: {
    approvalTitle: (title) => `Nächsten Schritt genehmigen: ${title}`,
    approvalBodyWithPreview: (count, preview) => `${count} ausstehende Freigabe(n): ${preview}`,
    approvalBodyDefault: (count) => `Diese Sitzung wartet auf ${count} Freigabe(n), bevor sie fortfahren kann.`,
    approvalBadge: 'Freigabe nötig',
    approvalTimestamp: 'Jetzt',
    approvalAction: 'Genehmigen',
    publishTitle: (title) => `„${title}“ live teilen`,
    publishBodyWithPreview: (kind, preview) => `Dieses ${kind}-Projekt ist bereit. ${preview}`,
    publishBodyDefault: (kind) => `Veröffentliche dein neuestes ${kind}-Projekt mit einem Klick als Live-Link.`,
    publishBadge: 'Bereit zum Teilen',
    publishTimestamp: 'Kürzlich',
    publishAction: 'Live veröffentlichen',
    draftTitle: (title) => `An „${title}“ weiterarbeiten`,
    draftBodyDefault: 'Öffne diese Sitzung erneut oder lass mich im Hintergrund daran weiterarbeiten.',
    draftBadge: 'Entwurf',
    draftTimestamp: 'Gespeichert',
    draftAction: 'Öffnen',
    defaultPrompt: 'Entwirf ein gemütliches Pixel-Art-Arcade-Spielkonzept mit passendem Launch-Poster',
    focusPrompt: (focus) => `Schlage drei Feinschliff-Ideen und einen Teaser-Plan vor für: ${focus}`,
    defaultTitle: 'Starte einen neuen Kreativ-Sprint',
    focusTitle: 'Neue Impulse für deinen aktuellen Fokus',
    defaultBody: 'Starte im Hintergrund einen Spiel-Prototyp, ein Teaser-Video oder ein Markenposter, während wir weiterchatten.',
    focusBody: (focus) => `Basierend auf „${focus}“ kann ich Varianten entwerfen, Promo-Visuals erstellen oder einen neuen Prototyp starten.`,
    sparkBadge: 'Kreativ-Impuls',
    sparkTimestamp: 'Für dich gewählt',
    sparkAction: 'Im Dialog starten',
    scheduleTitle: 'Regelmäßige Check-ins einrichten',
    scheduleBody: 'Richte eine tägliche Zusammenfassung oder wöchentliche Inspiration ein.',
    scheduleBadge: 'Routine',
    scheduleTimestamp: 'Tipp',
    scheduleAction: 'Neues Follow-up',
  },
  fr: {
    approvalTitle: (title) => `Approuver l’étape suivante : ${title}`,
    approvalBodyWithPreview: (count, preview) => `${count} validation(s) en attente : ${preview}`,
    approvalBodyDefault: (count) => `Cette session attend ${count} validation(s) avant de continuer.`,
    approvalBadge: 'Validation requise',
    approvalTimestamp: 'Maintenant',
    approvalAction: 'Approuver',
    publishTitle: (title) => `Publier « ${title} » en ligne`,
    publishBodyWithPreview: (kind, preview) => `Ce projet ${kind} semble prêt. ${preview}`,
    publishBodyDefault: (kind) => `Transformez votre dernier projet ${kind} en lien partageable en un clic.`,
    publishBadge: 'Prêt à partager',
    publishTimestamp: 'Récent',
    publishAction: 'Publier',
    draftTitle: (title) => `Reprendre « ${title} »`,
    draftBodyDefault: 'Revenez dans cette session ou demandez-moi de la poursuivre en arrière-plan.',
    draftBadge: 'Brouillon',
    draftTimestamp: 'Enregistré',
    draftAction: 'Ouvrir',
    defaultPrompt: 'Crée un concept de jeu d’arcade pixel-art chaleureux avec son affiche de lancement',
    focusPrompt: (focus) => `Propose trois idées d’amélioration et un plan teaser pour : ${focus}`,
    defaultTitle: 'Lancer un nouveau sprint créatif',
    focusTitle: 'Nouvelles pistes pour votre objectif actuel',
    defaultBody: 'Lancez un prototype de jeu, une vidéo teaser ou une affiche en arrière-plan tout en continuant à discuter.',
    focusBody: (focus) => `À partir de « ${focus} », je peux proposer des variantes, des visuels promo ou un nouveau prototype.`,
    sparkBadge: 'Étincelle créative',
    sparkTimestamp: 'Sélectionné pour vous',
    sparkAction: 'Démarrer',
    scheduleTitle: 'Planifier un suivi régulier',
    scheduleBody: 'Configurez un résumé quotidien ou une routine hebdomadaire d’idées créatives.',
    scheduleBadge: 'Routine',
    scheduleTimestamp: 'Astuce',
    scheduleAction: 'Nouveau suivi',
  },
  ru: {
    approvalTitle: (title) => `Подтвердите следующий шаг: ${title}`,
    approvalBodyWithPreview: (count, preview) => `Ожидает подтверждения (${count}): ${preview}`,
    approvalBodyDefault: (count) => `Для продолжения этой сессии требуется подтверждений: ${count}.`,
    approvalBadge: 'Нужно подтверждение',
    approvalTimestamp: 'Сейчас',
    approvalAction: 'Подтвердить',
    publishTitle: (title) => `Опубликовать «${title}»`,
    publishBodyWithPreview: (kind, preview) => `Проект (${kind}) готов к публикации. ${preview}`,
    publishBodyDefault: (kind) => `Опубликуйте проект (${kind}) по публичной ссылке в один клик.`,
    publishBadge: 'Готово к публикации',
    publishTimestamp: 'Недавно',
    publishAction: 'Опубликовать',
    draftTitle: (title) => `Продолжить «${title}»`,
    draftBodyDefault: 'Вернитесь к этой сессии или попросите меня продолжить её в фоне.',
    draftBadge: 'Черновик',
    draftTimestamp: 'Сохранено',
    draftAction: 'Открыть',
    defaultPrompt: 'Создай концепт уютной пиксельной аркадной игры и постер для запуска',
    focusPrompt: (focus) => `Предложи три идеи доработки и план тизера для: ${focus}`,
    defaultTitle: 'Новый творческий спринт',
    focusTitle: 'Свежие идеи для вашей текущей цели',
    defaultBody: 'Запустите прототип игры, тизер-видео или постер в фоне, пока мы продолжаем общаться.',
    focusBody: (focus) => `На основе «${focus}» я могу подготовить варианты, промо-визуал или новый прототип.`,
    sparkBadge: 'Идея',
    sparkTimestamp: 'Подобрано для вас',
    sparkAction: 'Начать в диалоге',
    scheduleTitle: 'Настроить регулярные сводки',
    scheduleBody: 'Включите ежедневный дайджест проектов или еженедельную подборку идей.',
    scheduleBadge: 'Расписание',
    scheduleTimestamp: 'Совет',
    scheduleAction: 'Новое напоминание',
  },
  es: {
    approvalTitle: (title) => `Aprobar siguiente paso para ${title}`,
    approvalBodyWithPreview: (count, preview) => `${count} aprobación(es) pendiente(s): ${preview}`,
    approvalBodyDefault: (count) => `Esta sesión tiene ${count} aprobación(es) pendiente(s) antes de continuar.`,
    approvalBadge: 'Requiere aprobación',
    approvalTimestamp: 'Ahora',
    approvalAction: 'Aprobar',
    publishTitle: (title) => `Compartir "${title}" en vivo`,
    publishBodyWithPreview: (kind, preview) => `Este proyecto de ${kind} está listo. ${preview}`,
    publishBodyDefault: (kind) => `Convierte tu último proyecto de ${kind} en un enlace público con un clic.`,
    publishBadge: 'Listo para compartir',
    publishTimestamp: 'Reciente',
    publishAction: 'Publicar',
    draftTitle: (title) => `Retomar "${title}"`,
    draftBodyDefault: 'Vuelve a esta sesión o pídeme que la continúe en segundo plano.',
    draftBadge: 'Borrador',
    draftTimestamp: 'Guardado',
    draftAction: 'Abrir',
    defaultPrompt: 'Crea un concepto de juego arcade pixel-art acogedor con su póster de lanzamiento',
    focusPrompt: (focus) => `Sugiere tres ideas de mejora y un plan de avance para: ${focus}`,
    defaultTitle: 'Prueba un nuevo sprint creativo',
    focusTitle: 'Nuevos enfoques para tu objetivo actual',
    defaultBody: 'Inicia un prototipo de juego, un video teaser o un póster en segundo plano mientras seguimos conversando.',
    focusBody: (focus) => `Según "${focus}", puedo crear variaciones rápidas, visuales promocionales o un nuevo prototipo.`,
    sparkBadge: 'Chispa creativa',
    sparkTimestamp: 'Elegido para ti',
    sparkAction: 'Iniciar en diálogo',
    scheduleTitle: 'Configura seguimientos periódicos',
    scheduleBody: 'Programa un resumen diario o inspiración semanal para seguir tus proyectos.',
    scheduleBadge: 'Rutina',
    scheduleTimestamp: 'Consejo',
    scheduleAction: 'Nuevo seguimiento',
  },
  pt: {
    approvalTitle: (title) => `Aprovar próxima etapa de ${title}`,
    approvalBodyWithPreview: (count, preview) => `${count} aprovação(ões) pendente(s): ${preview}`,
    approvalBodyDefault: (count) => `Esta sessão aguarda ${count} aprovação(ões) antes de continuar.`,
    approvalBadge: 'Precisa de aprovação',
    approvalTimestamp: 'Agora',
    approvalAction: 'Aprovar',
    publishTitle: (title) => `Compartilhar "${title}" ao vivo`,
    publishBodyWithPreview: (kind, preview) => `Este projeto de ${kind} parece pronto. ${preview}`,
    publishBodyDefault: (kind) => `Transforme seu projeto de ${kind} mais recente em um link compartilhável com um clique.`,
    publishBadge: 'Pronto para compartilhar',
    publishTimestamp: 'Recente',
    publishAction: 'Publicar',
    draftTitle: (title) => `Retomar "${title}"`,
    draftBodyDefault: 'Volte para esta sessão ou peça para eu continuá-la em segundo plano.',
    draftBadge: 'Rascunho',
    draftTimestamp: 'Salvo',
    draftAction: 'Abrir',
    defaultPrompt: 'Crie um conceito aconchegante de jogo arcade em pixel art com um pôster de lançamento',
    focusPrompt: (focus) => `Sugira três ideias de refinamento e um plano de teaser para: ${focus}`,
    defaultTitle: 'Comece um novo sprint criativo',
    focusTitle: 'Novos ângulos para o seu foco atual',
    defaultBody: 'Inicie um protótipo de jogo, vídeo teaser ou pôster em segundo plano enquanto continuamos conversando.',
    focusBody: (focus) => `Com base em "${focus}", posso criar variações, visuais promocionais ou um novo protótipo.`,
    sparkBadge: 'Faísca criativa',
    sparkTimestamp: 'Escolhido para você',
    sparkAction: 'Iniciar no diálogo',
    scheduleTitle: 'Configure acompanhamentos periódicos',
    scheduleBody: 'Defina um resumo diário ou rotina semanal de inspiração para seus projetos.',
    scheduleBadge: 'Rotina',
    scheduleTimestamp: 'Dica',
    scheduleAction: 'Novo acompanhamento',
  },
  it: {
    approvalTitle: (title) => `Approva il prossimo passo per ${title}`,
    approvalBodyWithPreview: (count, preview) => `${count} approvazione/i in attesa: ${preview}`,
    approvalBodyDefault: (count) => `Questa sessione ha ${count} approvazione/i in attesa prima di continuare.`,
    approvalBadge: 'Richiede approvazione',
    approvalTimestamp: 'Ora',
    approvalAction: 'Approva',
    publishTitle: (title) => `Condividi "${title}" live`,
    publishBodyWithPreview: (kind, preview) => `Questo progetto ${kind} sembra pronto. ${preview}`,
    publishBodyDefault: (kind) => `Trasforma il tuo ultimo progetto ${kind} in un link condivisibile con un clic.`,
    publishBadge: 'Pronto da condividere',
    publishTimestamp: 'Recente',
    publishAction: 'Pubblica live',
    draftTitle: (title) => `Riprendi "${title}"`,
    draftBodyDefault: 'Torna a questa sessione o chiedimi di continuarla in background.',
    draftBadge: 'Bozza',
    draftTimestamp: 'Salvato',
    draftAction: 'Apri',
    defaultPrompt: 'Crea un concept di gioco arcade pixel-art accogliente con relativo poster di lancio',
    focusPrompt: (focus) => `Suggerisci tre idee di rifinitura e un piano teaser per: ${focus}`,
    defaultTitle: 'Prova un nuovo sprint creativo',
    focusTitle: 'Nuovi spunti per il tuo obiettivo attuale',
    defaultBody: 'Avvia in background un prototipo di gioco, un video teaser o un poster mentre continuiamo a chattare.',
    focusBody: (focus) => `In base a "${focus}", posso preparare varianti rapide, visual promo o un nuovo prototipo.`,
    sparkBadge: 'Spunto creativo',
    sparkTimestamp: 'Scelto per te',
    sparkAction: 'Avvia in chat',
    scheduleTitle: 'Imposta un aggiornamento periodico',
    scheduleBody: 'Configura un riepilogo giornaliero o spunti settimanali sui tuoi progetti.',
    scheduleBadge: 'Routine',
    scheduleTimestamp: 'Consiglio',
    scheduleAction: 'Nuovo follow-up',
  },
  tr: {
    approvalTitle: (title) => `${title} için sonraki adımı onayla`,
    approvalBodyWithPreview: (count, preview) => `${count} onay bekleniyor: ${preview}`,
    approvalBodyDefault: (count) => `Bu oturumun devam etmesi için ${count} bekleyen onay var.`,
    approvalBadge: 'Onay gerekiyor',
    approvalTimestamp: 'Şimdi',
    approvalAction: 'Onayla',
    publishTitle: (title) => `"${title}" projesini canlı paylaş`,
    publishBodyWithPreview: (kind, preview) => `Bu ${kind} projesi hazır görünüyor. ${preview}`,
    publishBodyDefault: (kind) => `En son ${kind} projenizi tek tıkla paylaşılabilir canlı bağlantıya dönüştürün.`,
    publishBadge: 'Paylaşıma hazır',
    publishTimestamp: 'Yakın zamanda',
    publishAction: 'Canlı yayınla',
    draftTitle: (title) => `"${title}" ile devam et`,
    draftBodyDefault: 'Bu oturuma geri dönün veya arka planda devam etmemi isteyin.',
    draftBadge: 'Taslak',
    draftTimestamp: 'Kaydedildi',
    draftAction: 'Aç',
    defaultPrompt: 'Sıcak bir piksel sanat atari oyunu konsepti ve uyumlu bir lansman posteri oluştur',
    focusPrompt: (focus) => `Şunun için üç geliştirme fikri ve tanıtım planı öner: ${focus}`,
    defaultTitle: 'Yeni bir yaratıcı sprint başlat',
    focusTitle: 'Mevcut odağınız için yeni fikirler',
    defaultBody: 'Sohbete devam ederken arka planda bir oyun prototipi, tanıtım videosu veya poster başlatın.',
    focusBody: (focus) => `"${focus}" doğrultusunda hızlı varyasyonlar, tanıtım görselleri veya yeni bir prototip hazırlayabilirim.`,
    sparkBadge: 'Yaratıcı kıvılcım',
    sparkTimestamp: 'Sizin için seçildi',
    sparkAction: 'Sohbette başlat',
    scheduleTitle: 'Düzenli takip planla',
    scheduleBody: 'Projelerinizi özetlemem için günlük özet veya haftalık ilham rutini ayarlayın.',
    scheduleBadge: 'Rutin',
    scheduleTimestamp: 'İpucu',
    scheduleAction: 'Yeni takip',
  },
};

export function generateProactiveBriefs(input: BriefGenerationInput): PersonalAgentBriefItem[] {
  const dismissed = new Set(input.dismissedIds);
  const items: PersonalAgentBriefItem[] = [];
  const cjkFallback = Boolean(input.hasChineseContext)
    || input.memories.some((m) => /[\u4e00-\u9fff]/.test(m.content));
  const lang = resolvePersonalAgentLang(input.locale, cjkFallback);
  const copy = BRIEF_COPY[lang];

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
        title: copy.approvalTitle(s.title),
        body: s.previewText
          ? copy.approvalBodyWithPreview(s.pendingApprovalCount, s.previewText)
          : copy.approvalBodyDefault(s.pendingApprovalCount),
        badge: copy.approvalBadge,
        timestampLabel: copy.approvalTimestamp,
        chatId: s.chatId,
        actionLabel: copy.approvalAction,
        actionKind: 'approve',
      });
    }
  }

  // 2. Finished Work Agent projects ready to publish as a live shareable link.
  const publishable = input.sessions.filter(
    (s) => s.state === 'idle' && s.latestProjectKind && s.latestProjectId && s.pendingApprovalCount === 0,
  );
  for (const s of publishable.slice(0, 2)) {
    const projectKind = s.latestProjectKind ?? 'project';
    pushIfVisible({
      id: `brief-publish-${s.chatId}`,
      kind: 'publish_ready',
      title: copy.publishTitle(s.title),
      body: s.previewText
        ? copy.publishBodyWithPreview(projectKind, s.previewText)
        : copy.publishBodyDefault(projectKind),
      badge: copy.publishBadge,
      timestampLabel: copy.publishTimestamp,
      chatId: s.chatId,
      actionLabel: copy.publishAction,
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
      title: copy.draftTitle(d.title),
      body: d.previewText || copy.draftBodyDefault,
      badge: copy.draftBadge,
      timestampLabel: copy.draftTimestamp,
      chatId: d.chatId,
      actionLabel: copy.draftAction,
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
    badge: copy.sparkBadge,
    timestampLabel: copy.sparkTimestamp,
    actionLabel: copy.sparkAction,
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
      badge: copy.scheduleBadge,
      timestampLabel: copy.scheduleTimestamp,
      actionLabel: copy.scheduleAction,
      actionKind: 'create_schedule',
    });
  }

  return items;
}
