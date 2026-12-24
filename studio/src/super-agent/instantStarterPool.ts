/**
 * Zero-token Turn-1 instant starter response pool (Plan X).
 *
 * When a user accepts a placeholder via Tab or picks Random inspiration and sends
 * the prompt completely unmodified (no custom edits, no user attachments), we
 * immediately render either:
 *   - Layer B: an existing bundled repository deliverable (Design HTML template,
 *     Motion local MP4 starter, or bundled playable Game) inside the native
 *     Artifact Browser Pane with simulated execution steps and a native ChoiceCard
 *     offering one-click customization; or
 *   - Layer A: a rotating pure-text brainstorming reply + native ChoiceCard for
 *     cold-start ideation prompts.
 *
 * Hard redline: any user edit, custom prompt, attached user file, or Turn-2
 * customization handoff ALWAYS goes through the real login / balance / backend flow.
 */
import { designRoutes, type DesignScenarioId } from '../../../shared/design-project';
import type {
  SuperAgentArtifact,
  SuperAgentChat,
  SuperAgentChoiceCard,
  SuperAgentIntent,
  SuperAgentMessage,
  SuperAgentResourceAttachment,
} from '../../../shared/super-agent';
import { sanitizeSnakeEnum, sanitizeV2EntityId } from '../../../tracking/v2/contract.ts';
import type { V2Page, V2PageScene, V2Studio, V2WorkType } from '../../../tracking/v2/enums.ts';
import type { Translate } from '../i18n/messages';
import {
  DEFAULT_RANDOM_INSPIRATION_IDS,
  HOME_PLACEHOLDER_IDS,
  HOME_PLACEHOLDER_PROMPTS,
  MOTION_PLACEHOLDER_PROMPTS,
  RANDOM_INSPIRATIONS,
  getHomePlaceholderPrompts,
  getMotionPlaceholderPrompts,
  getStudioRandomInspirations,
  type PromptStarterStudio,
} from './studioPromptStarters';
import type { SuperAgentCreationModeId } from './ModeResourceShowcase';

export const INSTANT_STARTER_CHAT_ID = '__instant_starter_preview__';

export function isInstantStarterChat(chat: Pick<SuperAgentChat, 'id'> | null | undefined): boolean {
  return chat?.id === INSTANT_STARTER_CHAT_ID;
}

export type InstantStarterDeliverable =
  | {
      kind: 'design';
      templateId: string;
      scenario: DesignScenarioId;
      titleEn: string;
      titleZh: string;
      modeId: SuperAgentCreationModeId;
      intent: SuperAgentIntent;
      stepEn: string;
      stepZh: string;
      replyEn: string;
      replyZh: string;
      customizePromptEn: string;
      customizePromptZh: string;
    }
  | {
      kind: 'motion';
      templateId: string;
      videoUrl: string;
      titleEn: string;
      titleZh: string;
      modeId: SuperAgentCreationModeId;
      intent: SuperAgentIntent;
      stepEn: string;
      stepZh: string;
      replyEn: string;
      replyZh: string;
      customizePromptEn: string;
      customizePromptZh: string;
    }
  | {
      kind: 'game';
      gameId: string;
      orientation: 'portrait' | 'landscape';
      titleEn: string;
      titleZh: string;
      modeId: SuperAgentCreationModeId;
      intent: SuperAgentIntent;
      stepEn: string;
      stepZh: string;
      replyEn: string;
      replyZh: string;
      customizePromptEn: string;
      customizePromptZh: string;
    }
  | {
      kind: 'text';
      poolKey: 'viral_ideas' | 'capabilities' | 'hook_breakdown';
      intent: SuperAgentIntent;
    };

export type InstantStarterMatch = {
  id: string;
  studio: PromptStarterStudio;
  layer: 'A' | 'B';
  deliverable: InstantStarterDeliverable;
};

type StarterBindingSpec = {
  id: string;
  studio: PromptStarterStudio;
  /** Canonical EN / ZH source prompts to match against (also matched via i18n translateFn). */
  canonicalEn: string;
  canonicalZh?: string;
  deliverable: InstantStarterDeliverable;
};

const DESIGN_PITCH_DECK: InstantStarterDeliverable = {
  kind: 'design',
  templateId: 'deck-swiss-international',
  scenario: 'deck',
  titleEn: 'Demo Day Pitch Deck (8 Slides)',
  titleZh: 'Demo Day 极简融资路演 PPT（8 页）',
  modeId: 'design',
  intent: 'slides',
  stepEn: 'Loading interactive Demo Day pitch deck template…',
  stepZh: '正在加载高转化 Demo Day 路演 PPT 模板…',
  replyEn: 'Here is a live **Demo Day Fundraising Pitch Deck** in the preview pane on the right. Every slide uses clean executive hierarchy and is ready to customize with your own story and export to `.pptx`.',
  replyZh: '已在右侧为你直接打开 **Demo Day 极简融资路演 PPT 实时预览**。每页聚焦核心观点与大数字，你可以直接翻看排版效果，再一键换成自己的项目内容并导出 `.pptx`。',
  customizePromptEn: 'Customize this Demo Day pitch deck template with my own startup topic, metrics, and brand palette.',
  customizePromptZh: '保留这套 Demo Day 融资路演 PPT 版式，换成我的真实项目名称、核心增长指标与配色方案。',
};

const DESIGN_LIVE_DASHBOARD: InstantStarterDeliverable = {
  kind: 'design',
  templateId: 'live-dashboard',
  scenario: 'live-artifact',
  titleEn: 'SaaS Team & Revenue Live Dashboard',
  titleZh: 'SaaS 营收与留存实时经营看板',
  modeId: 'design',
  intent: 'website',
  stepEn: 'Loading interactive SaaS live dashboard template…',
  stepZh: '正在加载深色可交互 SaaS 经营看板工程…',
  replyEn: 'Your **interactive SaaS Team & Revenue Dashboard** is live on the right. Explore the KPI cards and charts directly, then plug in your own metrics or brand styling whenever you are ready.',
  replyZh: '已在右侧直接打开 **可交互 SaaS 经营与留存实时看板**。你可以直接点击查看图表和指标结构，满意的话一键接入你自己的业务数据。',
  customizePromptEn: 'Customize this live SaaS dashboard template with my own business KPIs, channels, and color theme.',
  customizePromptZh: '基于这套实时 SaaS 经营看板，换成我的真实业务指标、数据表和品牌配色。',
};

const DESIGN_XHS_CAROUSEL: InstantStarterDeliverable = {
  kind: 'design',
  templateId: 'card-xiaohongshu',
  scenario: 'mobile-app',
  titleEn: '4:5 Editorial Social Carousel Cards',
  titleZh: '4:5 杂志风小红书社媒多图卡片',
  modeId: 'design',
  intent: 'poster',
  stepEn: 'Loading 4:5 editorial social carousel template…',
  stepZh: '正在加载 4:5 杂志风小红书社媒卡片工程…',
  replyEn: 'Your **4:5 Editorial Social Carousel** is open on the right. Every card has balanced typography and safe margins ready for social publishing—swap in your own topic or product photos next.',
  replyZh: '已在右侧直接打开 **4:5 杂志风社媒多图卡片预览**。封面标题层次和留白已经调好、文字全可改，满意的话直接换成你的选题或商品卖点。',
  customizePromptEn: 'Remix this 4:5 editorial social carousel with my own topic, headlines, and brand colors.',
  customizePromptZh: '保留这套 4:5 杂志风社媒卡片版式，换成我的行业干货或商品卖点与品牌色。',
};

const DESIGN_BRAND_SITE: InstantStarterDeliverable = {
  kind: 'design',
  templateId: 'velar-luxury-real-estate',
  scenario: 'prototype',
  titleEn: 'Minimalist Brand Launch Website',
  titleZh: '极简高质感交互品牌发布官网',
  modeId: 'design',
  intent: 'website',
  stepEn: 'Loading interactive brand launch website template…',
  stepZh: '正在加载极简高质感品牌发布官网工程…',
  replyEn: 'An **interactive minimalist brand launch site** is live on the right—scroll through the storytelling sections and animations, then swap in your brand name, product imagery, and CTA.',
  replyZh: '已在右侧直接打开 **极简高质感品牌发布官网预览**，可以上下滚动体验完整叙事与动效；需要改成你的产品官网时直接告诉我品牌与卖点即可。',
  customizePromptEn: 'Customize this interactive brand website with my product name, story, visuals, and launch CTA.',
  customizePromptZh: '沿用这套高质感品牌发布官网结构，换成我的产品名称、视觉卖点与预约 CTA。',
};

const DESIGN_SWISS_DECK: InstantStarterDeliverable = {
  kind: 'design',
  templateId: 'deck-swiss-international',
  scenario: 'deck',
  titleEn: 'Swiss International Strategy Deck',
  titleZh: '瑞士国际网格高管战略汇报 PPT',
  modeId: 'design',
  intent: 'slides',
  stepEn: 'Loading Swiss International grid deck template…',
  stepZh: '正在加载瑞士国际网格战略汇报 PPT 模板…',
  replyEn: 'Opened the **Swiss International Strategy Deck** on the right. Browse the 16-column grid slides, then customize it with your actual deck outline.',
  replyZh: '已在右侧为你打开 **瑞士国际网格高管战略汇报 PPT 预览**。可直接翻阅排版层级，再一键替换成你的汇报大纲。',
  customizePromptEn: 'Customize this Swiss International strategy deck with my presentation outline and key numbers.',
  customizePromptZh: '保留这套瑞士国际网格 PPT 版式，替换成我的汇报大纲与真实业务数据。',
};

const DESIGN_SOCIAL_ANALYTICS: InstantStarterDeliverable = {
  kind: 'design',
  templateId: 'social-media-dashboard',
  scenario: 'prototype',
  titleEn: 'Social Growth & Analytics Dashboard',
  titleZh: '社媒增长与内容数据分析看板',
  modeId: 'design',
  intent: 'website',
  stepEn: 'Loading social growth analytics dashboard template…',
  stepZh: '正在加载社媒增长与数据分析看板工程…',
  replyEn: 'Your **Social Growth & Analytics Dashboard** is ready in the preview pane on the right. Inspect the channel metrics and charts, then tailor it to your channels.',
  replyZh: '已在右侧直接打开 **社媒增长与内容分析看板预览**，可直接查看多渠道指标与图表布局，下一步可换成你的真实数据。',
  customizePromptEn: 'Adapt this social analytics dashboard with my own social channels, metrics, and visual theme.',
  customizePromptZh: '基于这套社媒增长分析看板，接入我的渠道数据并调整指标维度。',
};

const DESIGN_SOCIAL_CAROUSEL: InstantStarterDeliverable = {
  kind: 'design',
  templateId: 'social-carousel',
  scenario: 'mobile-app',
  titleEn: '3-Slide Editorial Social Carousel',
  titleZh: '3 张强节奏杂志风社媒滑动图卡',
  modeId: 'design',
  intent: 'poster',
  stepEn: 'Loading 3-slide editorial social carousel template…',
  stepZh: '正在加载 3 张杂志风社媒滑动图卡模板…',
  replyEn: 'Opened the **3-Slide Editorial Social Carousel** on the right. All copy and colors stay editable once you customize it for your brand.',
  replyZh: '已在右侧直接打开 **3 张杂志风社媒滑动图卡预览**，你可以按这套节奏一键替换成自己的品牌文案和配色。',
  customizePromptEn: 'Remix this 3-slide social carousel with my brand copy, product angle, and color palette.',
  customizePromptZh: '沿用这套 3 张社媒滑动图卡排版，换成我的主题文案与品牌配色。',
};

const DESIGN_SAAS_LANDING: InstantStarterDeliverable = {
  kind: 'design',
  templateId: 'saas-landing',
  scenario: 'prototype',
  titleEn: 'High-Converting SaaS Landing Page',
  titleZh: '高转化 SaaS 产品官网落地页',
  modeId: 'design',
  intent: 'website',
  stepEn: 'Loading responsive SaaS landing page template…',
  stepZh: '正在加载响应式 SaaS 产品落地页工程…',
  replyEn: 'Opened the **SaaS Product Landing Page** on the right with hero messaging, feature cards, and pricing CTA. Swap in your product details to make it yours.',
  replyZh: '已在右侧直接打开 **高转化 SaaS 产品官网落地页预览**，包含首屏卖点、功能网格与定价转化区，随时可一键替换成你的产品信息。',
  customizePromptEn: 'Customize this SaaS landing page with my product positioning, features, and pricing tiers.',
  customizePromptZh: '保留这套 SaaS 落地页结构，换成我的产品定位、核心功能与套餐定价。',
};

const DESIGN_POSTER_HERO: InstantStarterDeliverable = {
  kind: 'design',
  templateId: 'poster-hero',
  scenario: 'poster',
  titleEn: 'Vertical 3:4 Launch Hero Poster',
  titleZh: '竖版 3:4 新品发布视觉海报',
  modeId: 'design',
  intent: 'poster',
  stepEn: 'Loading vertical 3:4 launch hero poster template…',
  stepZh: '正在加载竖版 3:4 新品发布视觉海报工程…',
  replyEn: 'Your **Vertical 3:4 Launch Poster** is live on the right. Every headline and layout block can be tailored to your campaign or event.',
  replyZh: '已在右侧直接打开 **竖版 3:4 新品发布视觉海报预览**，大字焦点和版式比例已锁定，随时可替换成你的活动标题与卖点。',
  customizePromptEn: 'Customize this vertical 3:4 launch poster with my event headline, dates, and visual theme.',
  customizePromptZh: '保留这套竖版 3:4 视觉海报版式，换成我的活动主题、日期与品牌配色。',
};

const MOTION_AUDIO: InstantStarterDeliverable = {
  kind: 'motion',
  templateId: 'starter-audio',
  videoUrl: '/motion-starters/starter-audio.mp4',
  titleEn: 'Arc One · 12s Product Highlight Motion',
  titleZh: 'Arc One · 12 秒旗舰耳机产品亮点动效',
  modeId: 'motion',
  intent: 'video',
  stepEn: 'Loading Motion Studio starter film (Arc One · 12s)…',
  stepZh: '正在加载 Motion 现成工程成片（Arc One · 12s）…',
  replyEn: 'Playing the **12s Product Highlight Motion** (`Arc One`) on the right. This is backed by an editable Motion timeline—customize the copy, product imagery, and pacing whenever you are ready.',
  replyZh: '已在右侧为你播放 **12 秒旗舰耳机产品亮点动效（Arc One）**。它对应完整可编辑 Motion 时间轴工程，随时可以换成你的产品名称、卖点文案和配色。',
  customizePromptEn: 'Keep this 12s product highlight motion pacing and replace the copy, colors, and visuals with my own product.',
  customizePromptZh: '沿用这套 12 秒产品亮点动效节奏，替换成我的产品名称、核心卖点和品牌色。',
};

const MOTION_WALLET: InstantStarterDeliverable = {
  kind: 'motion',
  templateId: 'starter-wallet',
  videoUrl: '/motion-starters/starter-wallet.mp4',
  titleEn: 'Pocket Pay · 12s 9:16 Vertical Promo',
  titleZh: 'Pocket Pay · 12 秒 9:16 竖屏应用宣传片',
  modeId: 'motion',
  intent: 'video',
  stepEn: 'Loading 9:16 vertical promo Motion starter (12s)…',
  stepZh: '正在加载 9:16 竖屏产品宣传片现成工程（12s）…',
  replyEn: 'Playing the **12s 9:16 Vertical Promo Reel** on the right. Every headline card and transition stays editable once you customize it for your app or offer.',
  replyZh: '已在右侧播放 **12 秒 9:16 竖屏产品节奏宣传片**，适合抖音/Reels 直接起量；下一步可一键换成你的 App 文案与配色。',
  customizePromptEn: 'Keep this 12s 9:16 vertical promo timeline and customize it with my own product name, hook, and brand colors.',
  customizePromptZh: '沿用这套 12 秒 9:16 竖屏宣传片节奏，替换成我的产品开场钩子、卖点与品牌色。',
};

const MOTION_NYT_GRAPH: InstantStarterDeliverable = {
  kind: 'motion',
  templateId: 'nyt-graph',
  videoUrl: '/motion-starters/nyt-graph.mp4',
  titleEn: 'Editorial Data Story Motion (15s)',
  titleZh: '编辑级动态数据科普短片（15s）',
  modeId: 'motion',
  intent: 'video',
  stepEn: 'Loading editorial animated data story project (15s)…',
  stepZh: '正在加载 15 秒编辑级动态数据科普工程…',
  replyEn: 'Playing the **15s Editorial Data Story Motion** on the right. Swap in your own data series, headline, and callout annotations to produce a custom video.',
  replyZh: '已在右侧播放 **15 秒编辑级动态数据科普短片**，折线与标注节奏已调优；下一步可直接换成你的数据主题与数字。',
  customizePromptEn: 'Use this animated data story motion style with my own topic, numbers, and key takeaway annotations.',
  customizePromptZh: '沿用这套动态数据科普动画风格，换成我的科普主题、数据趋势与重点标注。',
};

const MOTION_SLIDES: InstantStarterDeliverable = {
  kind: 'motion',
  templateId: 'starter-slides',
  videoUrl: '/motion-starters/starter-slides.mp4',
  titleEn: 'AI Slides · 15s Product Demo Motion',
  titleZh: 'AI Slides · 15 秒卡片转场产品介绍动效',
  modeId: 'motion',
  intent: 'video',
  stepEn: 'Loading AI Slides 15s Motion starter…',
  stepZh: '正在加载 15 秒 AI 演示卡片转场动效工程…',
  replyEn: 'Playing the **15s AI Slides Product Demo** on the right. Replace the feature cards and captions with your product story to render your own clip.',
  replyZh: '已在右侧播放 **15 秒 AI 演示卡片转场产品介绍动效**，可直接替换成你的产品功能卡片与字幕。',
  customizePromptEn: 'Customize this 15s product slide demo motion with my own 3 feature highlights and brand name.',
  customizePromptZh: '保留这套 15 秒卡片转场动效，替换成我的 3 个核心产品亮点与品牌名称。',
};

const MOTION_SERUM: InstantStarterDeliverable = {
  kind: 'motion',
  templateId: 'starter-serum',
  videoUrl: '/motion-starters/starter-serum.mp4',
  titleEn: 'Dew Lab · 12s Product Launch Motion',
  titleZh: 'Dew Lab · 12 秒护肤新品展示动效',
  modeId: 'motion',
  intent: 'video',
  stepEn: 'Loading skincare launch Motion starter (12s)…',
  stepZh: '正在加载 12 秒新品商业展示动效工程…',
  replyEn: 'Playing the **12s Product Launch Motion** (`Dew Lab`) on the right. Swap in your product name, hero ingredients or benefits, and color palette.',
  replyZh: '已在右侧播放 **12 秒商业质感新品展示短片（Dew Lab）**，随时可一键换成你的新品名称、卖点与配色。',
  customizePromptEn: 'Adapt this 12s product launch motion template with my own product name, benefits, and palette.',
  customizePromptZh: '沿用这套 12 秒新品商业展示短片模板，替换成我的商品名称、核心卖点与品牌色。',
};

const MOTION_BOLD: InstantStarterDeliverable = {
  kind: 'motion',
  templateId: 'starter-bold',
  videoUrl: '/motion-starters/starter-bold.mp4',
  titleEn: 'Big Type · 5s Kinetic Opener',
  titleZh: 'Big Type · 5 秒强对比动态大字开场',
  modeId: 'motion',
  intent: 'video',
  stepEn: 'Loading 5s kinetic typography opener…',
  stepZh: '正在加载 5 秒强对比动态大字开场工程…',
  replyEn: 'Playing the **5s Bold Kinetic Typography Opener** on the right—swap in your opening hook lines and brand colors to export.',
  replyZh: '已在右侧播放 **5 秒强对比动态大字卡点开场**，改几句标题文案即可直接套用于新品发布或视频片头。',
  customizePromptEn: 'Keep this 5s bold kinetic typography beat and replace the text with my own headline and brand colors.',
  customizePromptZh: '沿用这套 5 秒动态大字卡点节奏，替换成我的开场文案与品牌配色。',
};

const MOTION_SALSA: InstantStarterDeliverable = {
  kind: 'motion',
  templateId: 'starter-salsa',
  videoUrl: '/motion-starters/starter-salsa.mp4',
  titleEn: 'Salsa Nights · 10s Event Promo Poster',
  titleZh: 'Salsa Nights · 10 秒活力活动海报动效',
  modeId: 'motion',
  intent: 'video',
  stepEn: 'Loading 10s event promo motion poster…',
  stepZh: '正在加载 10 秒活力活动海报动效工程…',
  replyEn: 'Playing the **10s Vibrant Event Promo Motion** on the right. Swap in your event name, date, and visual palette to make it yours.',
  replyZh: '已在右侧播放 **10 秒活力活动海报节奏动效**，随时可以换成你的活动名称、时间与主题色。',
  customizePromptEn: 'Customize this 10s event promo motion poster with my event title, date, and colors.',
  customizePromptZh: '保留这套 10 秒活力活动海报动效，换成我的活动名称、日期与配色。',
};

const MOTION_DECISION_TREE: InstantStarterDeliverable = {
  kind: 'motion',
  templateId: 'decision-tree',
  videoUrl: '/motion-starters/decision-tree.mp4',
  titleEn: 'Decision Tree · 10s Logic Explainer',
  titleZh: 'Decision Tree · 10 秒逻辑拆解动效',
  modeId: 'motion',
  intent: 'video',
  stepEn: 'Loading 10s animated decision-tree explainer…',
  stepZh: '正在加载 10 秒交互决策树逻辑拆解工程…',
  replyEn: 'Playing the **10s Animated Decision-Tree Explainer** on the right. Replace the branches and labels to explain your own workflow or product logic.',
  replyZh: '已在右侧播放 **10 秒决策树逻辑拆解动画**，适合方案讲解与科普，下一步可换成你的步骤与节点文案。',
  customizePromptEn: 'Customize this 10s animated decision tree with my own workflow steps and node labels.',
  customizePromptZh: '沿用这套 10 秒逻辑拆解动画，换成我的业务步骤与节点文字。',
};

const GAME_GOLD_MINER: InstantStarterDeliverable = {
  kind: 'game',
  gameId: 'gold-miner',
  orientation: 'landscape',
  titleEn: 'Gold Miner Classic (Playable)',
  titleZh: '经典黄金矿工（即点即玩原型）',
  modeId: 'game',
  intent: 'game',
  stepEn: 'Loading playable Gold Miner template sandbox…',
  stepZh: '正在启动《经典黄金矿工》实时可玩沙盒…',
  replyEn: 'Your playable **Gold Miner Classic** prototype is live on the right—click directly inside the game canvas to test the claw physics! Ready to swap the theme, art style, or scoring rules?',
  replyZh: '已在右侧直接启动 **《经典黄金矿工》实时可玩原型**，现在就能直接点画面试玩抓钩手感！想换赛博/节日皮肤、改关卡难度或加连击道具随时告诉我。',
  customizePromptEn: 'Remix this Gold Miner game template with a fresh visual theme, custom power-ups, and faster combo pacing.',
  customizePromptZh: '基于这款黄金矿工可玩模板，帮我换一套全新主题皮肤并加入连击道具与难度升级。',
};

const GAME_ARCHERO: InstantStarterDeliverable = {
  kind: 'game',
  gameId: 'archero-bow-legend',
  orientation: 'portrait',
  titleEn: 'Archero Bow Legend (Playable)',
  titleZh: '弓箭弹幕肉鸽（即点即玩原型）',
  modeId: 'game',
  intent: 'game',
  stepEn: 'Loading playable 2D archer roguelike sandbox…',
  stepZh: '正在启动《弓箭弹幕肉鸽》实时可玩沙盒…',
  replyEn: 'Your playable **Archero Bow Legend** roguelike is live on the right—try dodging and shooting right now, then customize the hero, dungeon theme, or upgrade skills.',
  replyZh: '已在右侧启动 **《弓箭弹幕肉鸽》实时可玩原型**，可直接走位试玩！满意这个手感的话，下一步可一键换主角皮肤和三选一技能池。',
  customizePromptEn: 'Remix Archero Bow Legend into my own theme with new enemy waves and custom upgrade skills.',
  customizePromptZh: '基于这款弓箭弹幕肉鸽模板，换成我的主题画风并加入新技能词条和关底 Boss。',
};

const GAME_ROGUE_HORDE: InstantStarterDeliverable = {
  kind: 'game',
  gameId: 'rogue-horde-vanguard',
  orientation: 'portrait',
  titleEn: 'Rogue Horde Vanguard (Playable)',
  titleZh: '2D 弹幕割草生存（即点即玩原型）',
  modeId: 'game',
  intent: 'game',
  stepEn: 'Loading playable 2D bullet-dodge survivor sandbox…',
  stepZh: '正在启动 2D 弹幕肉鸽生存实时可玩沙盒…',
  replyEn: 'Your playable **2D Bullet-Dodge Roguelike** (`Rogue Horde Vanguard`) is live on the right—play a wave immediately, then remix the character art, weapons, or arena.',
  replyZh: '已在右侧直接启动 **2D 弹幕肉鸽生存可玩原型**，现在就能开跑试手感！想换像素小猫主角、改武器特效或加排行榜直接说。',
  customizePromptEn: 'Remix this 2D bullet-dodge roguelike with my own character theme, weapon upgrades, and difficulty curve.',
  customizePromptZh: '基于这款 2D 弹幕生存原型，换成我想要的角色主题与武器升级特效。',
};

const GAME_HIT_BRICK: InstantStarterDeliverable = {
  kind: 'game',
  gameId: 'classic-hit-brick',
  orientation: 'portrait',
  titleEn: 'Neon Hit Brick (Playable)',
  titleZh: '霓虹解压打砖块（即点即玩原型）',
  modeId: 'game',
  intent: 'game',
  stepEn: 'Loading playable Neon Hit Brick arcade sandbox…',
  stepZh: '正在启动《霓虹打砖块》实时可玩沙盒…',
  replyEn: 'Your playable **Neon Hit Brick** arcade demo is live on the right—drag to bounce and test the combos, then tell me how you want to restyle levels or power-ups.',
  replyZh: '已在右侧启动 **《霓虹解压打砖块》实时可玩原型**，可直接滑动试玩连击手感，下一步可以定制专属关卡和掉落道具。',
  customizePromptEn: 'Remix Neon Hit Brick with my own color theme, custom brick patterns, and multi-ball power-ups.',
  customizePromptZh: '基于这款霓虹打砖块原型，定制我的主题配色、创意砖块阵型和多球掉落道具。',
};

const GAME_KITTY_FISHING: InstantStarterDeliverable = {
  kind: 'game',
  gameId: 'kitty-fishing-bay',
  orientation: 'portrait',
  titleEn: 'Kitty Fishing Bay (Playable)',
  titleZh: '猫咪海湾钓鱼（即点即玩原型）',
  modeId: 'game',
  intent: 'game',
  stepEn: 'Loading playable Kitty Fishing Bay sandbox…',
  stepZh: '正在启动《猫咪海湾钓鱼》实时可玩沙盒…',
  replyEn: 'Your playable **Kitty Fishing Bay** mini-game is live on the right—cast your line directly in the preview, then customize the collectibles, scenery, or progression.',
  replyZh: '已在右侧启动 **《猫咪海湾钓鱼》治愈可玩原型**，现在就能甩杆试玩！想加稀有鱼类图鉴或换场景主题随时定制。',
  customizePromptEn: 'Remix Kitty Fishing Bay with new collectible fish species, custom boat upgrades, and day/night scenery.',
  customizePromptZh: '基于《猫咪海湾钓鱼》原型，扩展稀有图鉴、渔船升级与昼夜海景变化。',
};

const INSTANT_BINDINGS: readonly StarterBindingSpec[] = [
  // ── Creation Home 9 placeholders (Plan X — IDs aligned 1:1 with HOME_PLACEHOLDER_IDS) ──
  { id: HOME_PLACEHOLDER_IDS[0], studio: 'default', canonicalEn: HOME_PLACEHOLDER_PROMPTS[0], deliverable: DESIGN_PITCH_DECK },
  { id: HOME_PLACEHOLDER_IDS[1], studio: 'default', canonicalEn: HOME_PLACEHOLDER_PROMPTS[1], deliverable: DESIGN_LIVE_DASHBOARD },
  { id: HOME_PLACEHOLDER_IDS[2], studio: 'default', canonicalEn: HOME_PLACEHOLDER_PROMPTS[2], deliverable: DESIGN_XHS_CAROUSEL },
  { id: HOME_PLACEHOLDER_IDS[3], studio: 'default', canonicalEn: HOME_PLACEHOLDER_PROMPTS[3], deliverable: MOTION_AUDIO },
  { id: HOME_PLACEHOLDER_IDS[4], studio: 'default', canonicalEn: HOME_PLACEHOLDER_PROMPTS[4], deliverable: MOTION_WALLET },
  { id: HOME_PLACEHOLDER_IDS[5], studio: 'default', canonicalEn: HOME_PLACEHOLDER_PROMPTS[5], deliverable: GAME_GOLD_MINER },
  { id: HOME_PLACEHOLDER_IDS[6], studio: 'default', canonicalEn: HOME_PLACEHOLDER_PROMPTS[6], deliverable: DESIGN_BRAND_SITE },
  { id: HOME_PLACEHOLDER_IDS[7], studio: 'default', canonicalEn: HOME_PLACEHOLDER_PROMPTS[7], deliverable: MOTION_NYT_GRAPH },
  { id: HOME_PLACEHOLDER_IDS[8], studio: 'default', canonicalEn: HOME_PLACEHOLDER_PROMPTS[8], deliverable: { kind: 'text', poolKey: 'viral_ideas', intent: 'chat' } },

  // ── Creation Home Random Inspirations (10 items — IDs aligned 1:1 with DEFAULT_RANDOM_INSPIRATION_IDS) ──
  { id: DEFAULT_RANDOM_INSPIRATION_IDS[0], studio: 'default', canonicalEn: RANDOM_INSPIRATIONS.default.en[0], canonicalZh: RANDOM_INSPIRATIONS.default.zh[0], deliverable: { kind: 'text', poolKey: 'viral_ideas', intent: 'chat' } },
  { id: DEFAULT_RANDOM_INSPIRATION_IDS[1], studio: 'default', canonicalEn: RANDOM_INSPIRATIONS.default.en[1], canonicalZh: RANDOM_INSPIRATIONS.default.zh[1], deliverable: { kind: 'text', poolKey: 'capabilities', intent: 'chat' } },
  { id: DEFAULT_RANDOM_INSPIRATION_IDS[2], studio: 'default', canonicalEn: RANDOM_INSPIRATIONS.default.en[2], canonicalZh: RANDOM_INSPIRATIONS.default.zh[2], deliverable: { kind: 'text', poolKey: 'hook_breakdown', intent: 'chat' } },
  { id: DEFAULT_RANDOM_INSPIRATION_IDS[3], studio: 'default', canonicalEn: RANDOM_INSPIRATIONS.default.en[3], canonicalZh: RANDOM_INSPIRATIONS.default.zh[3], deliverable: DESIGN_SWISS_DECK },
  { id: DEFAULT_RANDOM_INSPIRATION_IDS[4], studio: 'default', canonicalEn: RANDOM_INSPIRATIONS.default.en[4], canonicalZh: RANDOM_INSPIRATIONS.default.zh[4], deliverable: DESIGN_SOCIAL_ANALYTICS },
  { id: DEFAULT_RANDOM_INSPIRATION_IDS[5], studio: 'default', canonicalEn: RANDOM_INSPIRATIONS.default.en[5], canonicalZh: RANDOM_INSPIRATIONS.default.zh[5], deliverable: DESIGN_SOCIAL_CAROUSEL },
  { id: DEFAULT_RANDOM_INSPIRATION_IDS[6], studio: 'default', canonicalEn: RANDOM_INSPIRATIONS.default.en[6], canonicalZh: RANDOM_INSPIRATIONS.default.zh[6], deliverable: DESIGN_SAAS_LANDING },
  { id: DEFAULT_RANDOM_INSPIRATION_IDS[7], studio: 'default', canonicalEn: RANDOM_INSPIRATIONS.default.en[7], canonicalZh: RANDOM_INSPIRATIONS.default.zh[7], deliverable: MOTION_SLIDES },
  { id: DEFAULT_RANDOM_INSPIRATION_IDS[8], studio: 'default', canonicalEn: RANDOM_INSPIRATIONS.default.en[8], canonicalZh: RANDOM_INSPIRATIONS.default.zh[8], deliverable: MOTION_SERUM },
  { id: DEFAULT_RANDOM_INSPIRATION_IDS[9], studio: 'default', canonicalEn: RANDOM_INSPIRATIONS.default.en[9], canonicalZh: RANDOM_INSPIRATIONS.default.zh[9], deliverable: GAME_ROGUE_HORDE },

  // ── Game Studio (top 5 bound 1:1 to bundled playable templates) ──
  { id: 'game_ri_gold_miner', studio: 'game', canonicalEn: RANDOM_INSPIRATIONS.game.en[0], canonicalZh: RANDOM_INSPIRATIONS.game.zh[0], deliverable: GAME_GOLD_MINER },
  { id: 'game_ri_archero', studio: 'game', canonicalEn: RANDOM_INSPIRATIONS.game.en[1], canonicalZh: RANDOM_INSPIRATIONS.game.zh[1], deliverable: GAME_ARCHERO },
  { id: 'game_ri_rogue_horde', studio: 'game', canonicalEn: RANDOM_INSPIRATIONS.game.en[2], canonicalZh: RANDOM_INSPIRATIONS.game.zh[2], deliverable: GAME_ROGUE_HORDE },
  { id: 'game_ri_hit_brick', studio: 'game', canonicalEn: RANDOM_INSPIRATIONS.game.en[3], canonicalZh: RANDOM_INSPIRATIONS.game.zh[3], deliverable: GAME_HIT_BRICK },
  { id: 'game_ri_kitty_fishing', studio: 'game', canonicalEn: RANDOM_INSPIRATIONS.game.en[4], canonicalZh: RANDOM_INSPIRATIONS.game.zh[4], deliverable: GAME_KITTY_FISHING },

  // ── Motion Studio (3 placeholders + top 8 inspirations bound 1:1 to local MP4 starters) ──
  { id: 'motion_ph_audio', studio: 'motion', canonicalEn: MOTION_PLACEHOLDER_PROMPTS[0], deliverable: MOTION_AUDIO },
  { id: 'motion_ph_wallet', studio: 'motion', canonicalEn: MOTION_PLACEHOLDER_PROMPTS[1], deliverable: MOTION_WALLET },
  { id: 'motion_ph_nyt', studio: 'motion', canonicalEn: MOTION_PLACEHOLDER_PROMPTS[2], deliverable: MOTION_NYT_GRAPH },
  { id: 'motion_ri_bold', studio: 'motion', canonicalEn: RANDOM_INSPIRATIONS.motion.en[0], canonicalZh: RANDOM_INSPIRATIONS.motion.zh[0], deliverable: MOTION_BOLD },
  { id: 'motion_ri_slides', studio: 'motion', canonicalEn: RANDOM_INSPIRATIONS.motion.en[1], canonicalZh: RANDOM_INSPIRATIONS.motion.zh[1], deliverable: MOTION_SLIDES },
  { id: 'motion_ri_serum', studio: 'motion', canonicalEn: RANDOM_INSPIRATIONS.motion.en[2], canonicalZh: RANDOM_INSPIRATIONS.motion.zh[2], deliverable: MOTION_SERUM },
  { id: 'motion_ri_salsa', studio: 'motion', canonicalEn: RANDOM_INSPIRATIONS.motion.en[3], canonicalZh: RANDOM_INSPIRATIONS.motion.zh[3], deliverable: MOTION_SALSA },
  { id: 'motion_ri_decision', studio: 'motion', canonicalEn: RANDOM_INSPIRATIONS.motion.en[4], canonicalZh: RANDOM_INSPIRATIONS.motion.zh[4], deliverable: MOTION_DECISION_TREE },
  { id: 'motion_ri_audio', studio: 'motion', canonicalEn: RANDOM_INSPIRATIONS.motion.en[5], canonicalZh: RANDOM_INSPIRATIONS.motion.zh[5], deliverable: MOTION_AUDIO },
  { id: 'motion_ri_wallet', studio: 'motion', canonicalEn: RANDOM_INSPIRATIONS.motion.en[6], canonicalZh: RANDOM_INSPIRATIONS.motion.zh[6], deliverable: MOTION_WALLET },
  { id: 'motion_ri_nyt', studio: 'motion', canonicalEn: RANDOM_INSPIRATIONS.motion.en[7], canonicalZh: RANDOM_INSPIRATIONS.motion.zh[7], deliverable: MOTION_NYT_GRAPH },

  // ── Design Studio (top 9 inspirations bound 1:1 to bundled Design HTML templates) ──
  { id: 'design_ri_swiss_deck', studio: 'design', canonicalEn: RANDOM_INSPIRATIONS.design.en[0], canonicalZh: RANDOM_INSPIRATIONS.design.zh[0], deliverable: DESIGN_SWISS_DECK },
  { id: 'design_ri_live_dashboard', studio: 'design', canonicalEn: RANDOM_INSPIRATIONS.design.en[1], canonicalZh: RANDOM_INSPIRATIONS.design.zh[1], deliverable: DESIGN_LIVE_DASHBOARD },
  { id: 'design_ri_xhs_carousel', studio: 'design', canonicalEn: RANDOM_INSPIRATIONS.design.en[2], canonicalZh: RANDOM_INSPIRATIONS.design.zh[2], deliverable: DESIGN_XHS_CAROUSEL },
  { id: 'design_ri_saas_landing', studio: 'design', canonicalEn: RANDOM_INSPIRATIONS.design.en[3], canonicalZh: RANDOM_INSPIRATIONS.design.zh[3], deliverable: DESIGN_SAAS_LANDING },
  { id: 'design_ri_poster_hero', studio: 'design', canonicalEn: RANDOM_INSPIRATIONS.design.en[4], canonicalZh: RANDOM_INSPIRATIONS.design.zh[4], deliverable: DESIGN_POSTER_HERO },
  { id: 'design_ri_pitch_deck', studio: 'design', canonicalEn: RANDOM_INSPIRATIONS.design.en[6], canonicalZh: RANDOM_INSPIRATIONS.design.zh[6], deliverable: DESIGN_PITCH_DECK },
  { id: 'design_ri_social_analytics', studio: 'design', canonicalEn: RANDOM_INSPIRATIONS.design.en[7], canonicalZh: RANDOM_INSPIRATIONS.design.zh[7], deliverable: DESIGN_SOCIAL_ANALYTICS },
  { id: 'design_ri_social_carousel', studio: 'design', canonicalEn: RANDOM_INSPIRATIONS.design.en[8], canonicalZh: RANDOM_INSPIRATIONS.design.zh[8], deliverable: DESIGN_SOCIAL_CAROUSEL },
  { id: 'design_ri_brand_site', studio: 'design', canonicalEn: RANDOM_INSPIRATIONS.design.en[9], canonicalZh: RANDOM_INSPIRATIONS.design.zh[9], deliverable: DESIGN_BRAND_SITE },
];

function normPrompt(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

/**
 * Resolves an unmodified preset placeholder or random inspiration string to its
 * 0-token instant starter binding across Home, Game, Motion, and Design studios.
 */
export function resolveInstantStarterMatch(input: {
  text: string;
  studio: PromptStarterStudio | null;
  locale: string;
  translateFn?: Translate;
}): InstantStarterMatch | null {
  const normalized = normPrompt(input.text);
  if (!normalized || !input.studio) return null;
  const supported = input.studio === 'default' || input.studio === 'game' || input.studio === 'motion' || input.studio === 'design';
  if (!supported) return null;

  const tr = input.translateFn;
  // Also precompute localized home/motion/default arrays so every non-English locale matches seamlessly.
  const homeLocalized = getHomePlaceholderPrompts(input.locale, tr);
  const defaultInspLocalized = getStudioRandomInspirations('default', input.locale, tr);
  const motionPhLocalized = tr ? getMotionPlaceholderPrompts(tr) : MOTION_PLACEHOLDER_PROMPTS;

  for (const spec of INSTANT_BINDINGS) {
    if (spec.studio !== input.studio && !(input.studio === 'default' && spec.studio === 'default')) continue;
    const candidates = new Set<string>([normPrompt(spec.canonicalEn)]);
    if (spec.canonicalZh) candidates.add(normPrompt(spec.canonicalZh));
    if (tr) candidates.add(normPrompt(tr(spec.canonicalEn)));

    const homeIdx = HOME_PLACEHOLDER_PROMPTS.indexOf(spec.canonicalEn);
    if (homeIdx >= 0 && homeLocalized[homeIdx]) candidates.add(normPrompt(homeLocalized[homeIdx]));
    const defaultInspIdx = RANDOM_INSPIRATIONS.default.en.indexOf(spec.canonicalEn);
    if (defaultInspIdx >= 0 && defaultInspLocalized[defaultInspIdx]) candidates.add(normPrompt(defaultInspLocalized[defaultInspIdx]));
    const motionIdx = MOTION_PLACEHOLDER_PROMPTS.indexOf(spec.canonicalEn);
    if (motionIdx >= 0 && motionPhLocalized[motionIdx]) candidates.add(normPrompt(motionPhLocalized[motionIdx]));

    if (candidates.has(normalized)) {
      return {
        id: spec.id,
        studio: spec.studio,
        layer: spec.deliverable.kind === 'text' ? 'A' : 'B',
        deliverable: spec.deliverable,
      };
    }
  }
  return null;
}

type LayerATextVariant = {
  replyZh: string;
  replyEn: string;
  cardTitleZh: string;
  cardTitleEn: string;
  cardSubtitleZh: string;
  cardSubtitleEn: string;
  options: readonly {
    id: string;
    labelZh: string;
    labelEn: string;
    descZh: string;
    descEn: string;
    promptZh: string;
    promptEn: string;
    modeId: SuperAgentCreationModeId;
  }[];
};

const LAYER_A_POOL: Record<'viral_ideas' | 'capabilities' | 'hook_breakdown', readonly LayerATextVariant[]> = {
  viral_ideas: [
    {
      replyZh: '不用准备素材，先从这 **3 个 2 分钟最容易出效果、可直接拿去用** 的方向里挑一个：\n\n1. **8 页极简融资 / 项目路演 PPT** — 只需给主题和核心数据，直接按瑞士网格排版并支持导出 `.pptx`。\n2. **12 秒旗舰新品亮点动效短片** — 干净节奏大字 + 产品亮点展示，时间轴文字随时可二次微调。\n3. **2D 黄金矿工 / 弹幕生存小游戏** — 基于高跑通 2D 模板二创，单指即可开玩并支持分享链接。',
      replyEn: 'No assets needed yet — pick from these **3 proven, 2-minute** starting directions:\n\n1. **8-Slide Minimalist Pitch Deck** — Clean Swiss grid layout with native `.pptx` export.\n2. **12s Product Highlight Motion Film** — Crisp beat-synced captions on an editable Motion timeline.\n3. **Playable 2D Arcade Mini-Game** — Remixed from a proven 2D base with instant browser play.',
      cardTitleZh: '选一个方向，立即开始定制生成',
      cardTitleEn: 'Pick a direction to start building',
      cardSubtitleZh: '首轮发散不消耗额度；点击确认后进入真实生成。',
      cardSubtitleEn: 'Ideation is free — confirming starts real generation.',
      options: [
        {
          id: 'idea_ppt',
          labelZh: '做一套 8 页可导出 PPTX 融资路演文稿',
          labelEn: 'Build an 8-slide exportable pitch deck',
          descZh: '高转化商业汇报 · 支持导出 PPTX',
          descEn: 'Executive grid · PPTX exportable',
          promptZh: '帮我做一份 8 页极简瑞士网格风格的产品路演 PPT，包含痛点、方案、核心指标与路线图，支持导出 PPTX。',
          promptEn: 'Build an 8-slide minimalist Swiss-grid product pitch deck covering problem, solution, traction, and roadmap (PPTX exportable).',
          modeId: 'design',
        },
        {
          id: 'idea_motion',
          labelZh: '做一条 12 秒旗舰新品亮点动效短片',
          labelEn: 'Create a 12s product highlight motion film',
          descZh: 'Motion 可编辑时间轴 · 随时改字换色',
          descEn: 'Editable Motion timeline · tweak copy anytime',
          promptZh: '帮我制作一条 12 秒极简商业质感新品亮点展示动效，带强节奏大字开场和 3 个卖点卡片。',
          promptEn: 'Create a 12-second sleek product highlight motion video with a bold kinetic opener and 3 benefit callout cards.',
          modeId: 'motion',
        },
        {
          id: 'idea_game',
          labelZh: '基于 2D 模板改一款专属解压小游戏',
          labelEn: 'Build a playable 2D arcade mini-game',
          descZh: '高跑通 2D 底座 · 15 秒上手即玩',
          descEn: 'Proven 2D base · instant browser play',
          promptZh: '帮我做一个 2D 竖屏摸鱼解压弹幕生存小游戏，单指操控走位、每波结束三选一升级，先出可玩原型。',
          promptEn: 'Build a playable 2D portrait bullet-dodge survivor mini-game with one-thumb movement and 3-choice wave upgrades.',
          modeId: 'game',
        },
      ],
    },
    {
      replyZh: '如果你希望第一个作品 **就能直接拿去做获客、卖货或汇报**，推荐从这 3 个方向起步：\n\n1. **4:5 杂志风社媒种草多图卡片** — 标题层级清晰、文字全可编辑，发小红书 / 社媒直接可用。\n2. **深色可交互 SaaS 营收与留存看板** — 真实代码可交互，支持筛选与图表展示。\n3. **12 秒 9:16 竖屏节奏宣传短片** — 前 3 秒大字钩子 + 轻快卡点转场，适合短视频起量。',
      replyEn: 'Want your first deliverable **ready for growth, sales, or reporting**? Pick one of these 3:\n\n1. **4:5 Editorial Social Carousel** — Editable typography sized for social feeds.\n2. **Interactive Dark SaaS KPI Dashboard** — Live runnable charts & filters.\n3. **12s 9:16 Vertical Promo Reel** — Punchy 3s hook built for short-form video.',
      cardTitleZh: '挑一个商业落地方向立刻开干',
      cardTitleEn: 'Choose a growth-ready deliverable',
      cardSubtitleZh: '选完后可在下方输入框补充你的品牌或产品名。',
      cardSubtitleEn: 'Pick one below or add your brand notes in the composer.',
      options: [
        {
          id: 'idea_carousel',
          labelZh: '做一组 4:5 杂志风社媒多图卡片',
          labelEn: 'Design a 4:5 editorial social carousel',
          descZh: '文字全可二次编辑 · 适合种草分享',
          descEn: 'Editable typography · ready to post',
          promptZh: '帮我设计一组 4 张 4:5 杂志风社媒干货/种草卡片，封面大标题吸睛、内页结构清晰且文字全可编辑。',
          promptEn: 'Design a 4-slide 4:5 editorial social carousel with a bold cover hook and editable content cards.',
          modeId: 'design',
        },
        {
          id: 'idea_dashboard',
          labelZh: '做深色可交互 SaaS 营收与留存看板',
          labelEn: 'Build an interactive dark SaaS dashboard',
          descZh: '纯代码可运行 · 带趋势图表',
          descEn: 'Runnable HTML · live charts',
          promptZh: '帮我搭建一个极简深色 SaaS 营收与留存经营看板，包含 MRR/留存 KPI 卡片、趋势折线和时间筛选。',
          promptEn: 'Build a sleek dark SaaS revenue & retention analytics dashboard with KPI cards, trend charts, and time-range filters.',
          modeId: 'design',
        },
        {
          id: 'idea_vertical_video',
          labelZh: '做一条 12 秒 9:16 竖屏节奏宣传片',
          labelEn: 'Make a 12s 9:16 vertical promo reel',
          descZh: '竖屏短视频规格 · 大字卡点',
          descEn: '9:16 vertical · beat-synced captions',
          promptZh: '帮我做一条 12 秒 9:16 竖屏产品节奏宣传片，前 3 秒大字抛出痛点，中段快切卖点并给行动号召。',
          promptEn: 'Make a 12-second 9:16 vertical product promo reel with a 3-second pain-point hook and beat-synced feature cuts.',
          modeId: 'motion',
        },
      ],
    },
  ],
  capabilities: [
    {
      replyZh: '一句话总结：**在这里你不是只拿文字建议，而是直接拿到“可运行、可预览、可继续微调”的成品。**\n\n- **可编辑 PPT & 社媒图文**：输入主题直出高颜值演示稿（支持导出 `.pptx`）或 4:5 杂志风社媒卡片。\n- **实时网站 & 数据看板**：产品发布官网、SaaS 营收看板，真实代码即开即交互。\n- **Motion 动效 & 2D 小游戏**：时间轴文字随时可改；2D 模板小游戏几分钟就能二创出可玩链接。',
      replyEn: 'In one sentence: **Ship editable, runnable deliverables — not just text advice.**\n\n- **Editable Decks & Social Cards**: Slide decks exportable to `.pptx` and 4:5 editorial carousels.\n- **Live Websites & Dashboards**: Interactive launch pages and SaaS KPI cockpits.\n- **Motion Films & Playable 2D Games**: Editable timelines and instant browser-playable prototypes.',
      cardTitleZh: '挑一个 2 分钟最快出效果的起点',
      cardTitleEn: 'Pick a 2-minute wow starter',
      cardSubtitleZh: '点击下方确认即可开始生成你的第一份作品。',
      cardSubtitleEn: 'Confirm below to generate your first custom deliverable.',
      options: [
        {
          id: 'cap_deck',
          labelZh: '做一套 8 页可导出 PPTX 路演文稿',
          labelEn: 'Build an 8-slide exportable pitch deck',
          descZh: '最受职场与创业者欢迎',
          descEn: 'Top-converting format · PPTX ready',
          promptZh: '帮我做一套 8 页极简瑞士网格风格的产品战略汇报 PPT，支持导出 PPTX。',
          promptEn: 'Create an 8-slide Swiss-grid product strategy presentation deck ready for PPTX export.',
          modeId: 'design',
        },
        {
          id: 'cap_site',
          labelZh: '做一个可交互产品发布官网 / 看板',
          labelEn: 'Build an interactive launch site or dashboard',
          descZh: '响应式实时代码 · 所见即所得',
          descEn: 'Live responsive HTML preview',
          promptZh: '帮我设计一个极简高质感的产品发布官网，带强视觉首屏、核心卖点交互卡和预约 CTA。',
          promptEn: 'Design a sleek minimalist product launch website with a bold hero, interactive feature cards, and waitlist CTA.',
          modeId: 'design',
        },
        {
          id: 'cap_motion',
          labelZh: '做一条 12 秒产品亮点动效视频',
          labelEn: 'Make a 12s product highlight motion clip',
          descZh: '时间轴文字全可改 · 高级节奏感',
          descEn: 'Editable timeline · crisp pacing',
          promptZh: '帮我制作一条 12 秒新品发布亮点动效短片，突出产品核心卖点与大字节奏转场。',
          promptEn: 'Make a 12-second product launch highlight motion video with bold kinetic transitions.',
          modeId: 'motion',
        },
      ],
    },
  ],
  hook_breakdown: [
    {
      replyZh: '拆解 **高转化产品发布片 & 爆款 2D 轻小游戏** 最抓人的前 5 秒结构：\n\n- **0–2 秒（强反差钩子）**：纯暗底大字抛出一个具体痛点提问（或游戏里一开局 2 秒就给出第一次爽感反馈），立刻锁住注意力。\n- **2–5 秒（节奏快切 / 即时回报）**：0.4 秒踩拍快切核心视觉卖点，第 5 秒骤停切回真实可感知的产品界面或升级选择。',
      replyEn: 'Here is why top **launch films & casual 2D games** hook viewers in the first 5 seconds:\n\n- **0–2s (Contrast Hook)**: A bold single question on a clean dark canvas — or an immediate tactile hit in a 2D game.\n- **2–5s (Beat Cut & Payoff)**: Fast 0.4s cuts across visual highlights snapping cleanly into the real product UI or upgrade choice.',
      cardTitleZh: '选一个微创新方向立刻复刻',
      cardTitleEn: 'Pick a twist to recreate right now',
      cardSubtitleZh: '确认后立即进入真实工程构建。',
      cardSubtitleEn: 'Confirming launches a real build for your twist.',
      options: [
        {
          id: 'hb_motion_10s',
          labelZh: '复刻「反差提问 + 踩拍快切」10 秒开场片',
          labelEn: 'Recreate a 10s question + beat-cut opener',
          descZh: 'Motion 可编辑时间轴工程',
          descEn: 'Editable Motion project',
          promptZh: '复刻「0–2 秒反差大字提问 + 2–5 秒踩拍快切」结构，帮我做一条 10 秒新品发布开场动效。',
          promptEn: 'Recreate a 10-second launch opener using a 0-2s bold question hook followed by beat-synced feature cuts.',
          modeId: 'motion',
        },
        {
          id: 'hb_vertical_reel',
          labelZh: '改成 9:16 竖屏 12 秒产品节奏宣传片',
          labelEn: 'Adapt into a 12s 9:16 vertical promo reel',
          descZh: '适配抖音 / Reels / Shorts 起量',
          descEn: 'Sized for Reels / TikTok / Shorts',
          promptZh: '用前 3 秒痛点提问加卡点字幕结构，做一条 12 秒 9:16 竖屏产品宣传片。',
          promptEn: 'Create a 12-second 9:16 vertical promo reel opening with a 3-second hook and beat-synced captions.',
          modeId: 'motion',
        },
        {
          id: 'hb_game_loop',
          labelZh: '做成前 5 秒即爽玩的 2D 弹幕解压小游戏',
          labelEn: 'Build an instant-action 2D arcade game',
          descZh: '开局即玩 + 波次三选一升级',
          descEn: 'Immediate action + 3-choice upgrades',
          promptZh: '做一个开局 3 秒就有爽快连击反馈的 2D 竖屏弹幕躲避小游戏，带升级三选一。',
          promptEn: 'Build a 2D portrait bullet-dodge mini-game with instant 3-second action feedback and 3-choice upgrades.',
          modeId: 'game',
        },
      ],
    },
  ],
};

export type InstantStarterTrackingMeta = {
  /** Controlled snake_case starter ID shared 1:1 across pick -> send -> customize. */
  starterId: string;
  /** Canonical v2 workspace studio (`super_agent` | `game` | `motion` | `design`). */
  studio: V2Studio;
  /** Canonical v2 deliverable work_type (`ppt` | `website` | `design` | `motion` | `game` | `none`). */
  workType: V2WorkType;
  /** Optional bundled template/game entity ID (Layer B only; undefined for Layer A text). */
  templateId?: string;
  layer: 'A' | 'B';
};

export type InstantStarterRunOrigin = {
  entryId: string;
  page: V2Page;
  scene?: V2PageScene;
};

/**
 * Resolves orthogonal Tracking v2 metadata (`studio`, `work_type`, `template_id`, `starterId`)
 * for an instant starter match without leaking any raw prompt text.
 */
export function resolveInstantStarterTrackingMeta(match: InstantStarterMatch): InstantStarterTrackingMeta {
  const studio: V2Studio =
    match.studio === 'game' || match.studio === 'motion' || match.studio === 'design'
      ? match.studio
      : 'super_agent';
  const starterId = sanitizeSnakeEnum(match.id) ?? 'instant_starter';
  const d = match.deliverable;
  if (d.kind === 'game') {
    return {
      starterId,
      studio,
      workType: 'game',
      templateId: sanitizeV2EntityId(d.gameId),
      layer: match.layer,
    };
  }
  if (d.kind === 'motion') {
    return {
      starterId,
      studio,
      workType: 'motion',
      templateId: sanitizeV2EntityId(d.templateId),
      layer: match.layer,
    };
  }
  if (d.kind === 'design') {
    const workType: V2WorkType =
      d.scenario === 'deck'
        ? 'ppt'
        : d.scenario === 'prototype' || d.scenario === 'live-artifact'
          ? 'website'
          : 'design';
    return {
      starterId,
      studio,
      workType,
      templateId: sanitizeV2EntityId(d.templateId),
      layer: match.layer,
    };
  }
  return {
    starterId,
    studio,
    workType: 'none',
    layer: match.layer,
  };
}

/**
 * Builds a single-underscore snake_case `option_value` (`<=128` chars) combining
 * starter ID + controlled customization action (never raw user text).
 */
export function formatInstantCustomizeOptionValue(starterId: string, action?: string): string {
  const cleanStarter = sanitizeSnakeEnum(starterId) ?? 'instant_starter';
  const cleanAction = sanitizeSnakeEnum(action) ?? 'default';
  const combined = `${cleanStarter}_${cleanAction}`;
  if (combined.length <= 128) return combined;
  return combined.slice(0, 128).replace(/_+$/, '') || cleanStarter;
}

export type InstantStarterHandoff = {
  prompt: string;
  modeId?: SuperAgentCreationModeId;
  projectTemplate?: { kind: 'design-template' | 'motion-template'; id: string; title: string; scenario?: DesignScenarioId };
  gameTemplateId?: string;
  /** Paired Tracking v2 context linking send -> preview view -> customize click -> AMR signin_finished. */
  tracking?: InstantStarterTrackingMeta & {
    entryId: string;
    originPage: V2Page;
    originScene?: V2PageScene;
  };
};

/**
 * Builds the real Turn-2 customization handoff payload when the user clicks
 * confirm on an instant starter ChoiceCard or types a follow-up request.
 */
export function resolveInstantStarterHandoff(input: {
  match: InstantStarterMatch;
  isZh: boolean;
  choiceOptionId?: string;
  customFollowUpText?: string;
  variantIndex?: number;
}): InstantStarterHandoff {
  const { match, isZh, choiceOptionId, customFollowUpText, variantIndex = 0 } = input;
  const d = match.deliverable;
  const customTrimmed = (customFollowUpText ?? '').trim();

  if (d.kind === 'text') {
    const variants = LAYER_A_POOL[d.poolKey];
    const variant = variants[variantIndex % variants.length] ?? variants[0];
    const picked = variant.options.find(opt => opt.id === choiceOptionId) ?? variant.options[0];
    const basePrompt = isZh ? picked.promptZh : picked.promptEn;
    return {
      prompt: customTrimmed && customTrimmed !== basePrompt ? `${basePrompt}\n${customTrimmed}` : basePrompt,
      modeId: picked.modeId,
    };
  }

  const baseCustomize = isZh ? d.customizePromptZh : d.customizePromptEn;
  let angleNote = '';
  if (choiceOptionId === 'customize_style') {
    angleNote = isZh ? '重点调整整体视觉风格与配色方案。' : 'Focus on refreshing the visual style and color palette.';
  } else if (choiceOptionId === 'customize_structure') {
    angleNote = isZh ? '重点扩展或调整模块结构与交互细节。' : 'Focus on expanding sections and refining interactive details.';
  }
  const combinedPrompt = customTrimmed || [baseCustomize, angleNote].filter(Boolean).join(' ');

  if (d.kind === 'design') {
    return {
      prompt: combinedPrompt,
      modeId: 'design',
      projectTemplate: {
        kind: 'design-template',
        id: d.templateId,
        title: isZh ? d.titleZh : d.titleEn,
        scenario: d.scenario,
      },
    };
  }
  if (d.kind === 'motion') {
    return {
      prompt: combinedPrompt,
      modeId: 'motion',
      projectTemplate: {
        kind: 'motion-template',
        id: d.templateId,
        title: isZh ? d.titleZh : d.titleEn,
      },
    };
  }
  return {
    prompt: combinedPrompt,
    modeId: 'game',
    gameTemplateId: d.gameId,
  };
}

export function buildInstantStarterArtifact(
  match: InstantStarterMatch,
  isZh: boolean,
  now: number,
): SuperAgentArtifact | null {
  const d = match.deliverable;
  if (d.kind === 'text') return null;

  if (d.kind === 'design') {
    return {
      id: `instant-design:${d.templateId}`,
      kind: 'design-project',
      title: isZh ? d.titleZh : d.titleEn,
      subtitle: isZh ? '现成模板即时预览 · 0 消耗' : 'Instant template preview · 0 cost',
      scenario: d.scenario,
      entry: 'example.html',
      url: designRoutes.catalogTemplatePreview(d.templateId, 'example.html'),
      createdAt: now,
      updatedAt: now,
      presentedAt: now,
    };
  }

  if (d.kind === 'motion') {
    return {
      id: `instant-motion:${d.templateId}`,
      kind: 'asset-video',
      title: isZh ? d.titleZh : d.titleEn,
      subtitle: isZh ? 'Motion 现成工程预览 · 0 消耗' : 'Instant Motion preview · 0 cost',
      url: d.videoUrl,
      mimeType: 'video/mp4',
      createdAt: now,
      updatedAt: now,
      presentedAt: now,
    };
  }

  return {
    id: `instant-game:${d.gameId}`,
    kind: 'game-project',
    projectId: d.gameId,
    title: isZh ? d.titleZh : d.titleEn,
    subtitle: isZh ? '内置可玩原型 · 0 消耗' : 'Playable template · 0 cost',
    scenario: d.orientation,
    url: `bundled:${d.gameId}`,
    createdAt: now,
    updatedAt: now,
    presentedAt: now,
  };
}

function buildLayerBChoiceCard(
  match: InstantStarterMatch,
  isZh: boolean,
  isGuest: boolean,
): SuperAgentChoiceCard {
  const ctaLabel = isGuest
    ? (isZh ? '免费登录定制我的版本（限时领体验额度）' : 'Sign in to customize (free starter credits)')
    : (isZh ? '基于此成品定制我的版本' : 'Customize my own version');
  return {
    id: `instant-choice:${match.id}`,
    title: isZh ? '满意这个现成底座？一键定制你的专属版本' : 'Like this ready-made base? Customize it for yourself',
    subtitle: isGuest
      ? (isZh ? '刚才的即时预览 0 消耗；登录后领新手体验额度，把内容换成你的真实主题。' : 'This instant preview used 0 credits. Sign in with free starter credits to personalize it.')
      : (isZh ? '刚才的即时预览 0 消耗；选一个改造重点或直接在下方输入你的修改要求。' : 'This instant preview used 0 credits. Pick a customization focus or describe changes below.'),
    groups: [
      {
        id: 'customize_focus',
        label: isZh ? '定制方向' : 'Customization focus',
        selectionMode: 'single',
        defaultOptionIds: ['customize_brand'],
        options: [
          {
            id: 'customize_brand',
            label: isZh ? '换成我的品牌 / 主题与真实内容' : 'Swap in my own brand, topic & content',
            description: isZh ? '保留高颜值结构，直接替换标题、卖点或数据' : 'Keep this proven layout and replace copy or data',
          },
          {
            id: 'customize_style',
            label: isZh ? '换一套视觉配色与整体风格' : 'Refresh visual style & color palette',
            description: isZh ? '调整深浅主题、主色调与字体氛围' : 'Restyle colors, typography, and visual mood',
          },
          {
            id: 'customize_structure',
            label: isZh ? '扩展模块 / 玩法并继续深化' : 'Expand sections or gameplay mechanics',
            description: isZh ? '在此底座上新增页面、镜头或关卡能力' : 'Add new sections, scenes, or mechanics on top',
          },
        ],
      },
    ],
    defaultActionLabel: ctaLabel,
    confirmActionLabel: ctaLabel,
  };
}

function buildLayerAChoiceCard(
  match: InstantStarterMatch,
  variant: LayerATextVariant,
  isZh: boolean,
  isGuest: boolean,
): SuperAgentChoiceCard {
  const ctaLabel = isGuest
    ? (isZh ? '登录领体验额度 · 按选中方向生成' : 'Sign in (free credits) & build selected')
    : (isZh ? '按选中方向开始生成' : 'Start building selected direction');
  return {
    id: `instant-choice:${match.id}`,
    title: isZh ? variant.cardTitleZh : variant.cardTitleEn,
    subtitle: isGuest
      ? (isZh ? '首轮点子 0 消耗；登录即可领新手体验额度，立刻把选中方向做成成品。' : 'Turn-1 ideation is free. Sign in for free starter credits to build your pick.')
      : (isZh ? variant.cardSubtitleZh : variant.cardSubtitleEn),
    groups: [
      {
        id: 'starter_direction',
        label: isZh ? '推荐起步方向' : 'Recommended starting direction',
        selectionMode: 'single',
        defaultOptionIds: [variant.options[0].id],
        options: variant.options.map(opt => ({
          id: opt.id,
          label: isZh ? opt.labelZh : opt.labelEn,
          description: isZh ? opt.descZh : opt.descEn,
        })),
      },
    ],
    defaultActionLabel: ctaLabel,
    confirmActionLabel: ctaLabel,
  };
}

export function buildInstantStarterChatSnapshot(input: {
  promptText: string;
  match: InstantStarterMatch;
  phase: 'loading' | 'ready';
  locale: string;
  isGuest: boolean;
  variantIndex?: number;
  now: number;
  artifact?: SuperAgentArtifact | null;
}): SuperAgentChat {
  const { promptText, match, phase, locale, isGuest, variantIndex = 0, now, artifact = null } = input;
  const isZh = locale.toLowerCase().startsWith('zh');
  const d = match.deliverable;

  const userMsg: SuperAgentMessage = {
    id: 'instant-user-1',
    role: 'user',
    text: promptText,
    createdAt: now,
    status: 'completed',
  };

  const messages: SuperAgentMessage[] = [userMsg];

  if (d.kind === 'text') {
    const variants = LAYER_A_POOL[d.poolKey];
    const variant = variants[variantIndex % variants.length] ?? variants[0];
    if (phase === 'loading') {
      messages.push({
        id: 'instant-tool-1',
        role: 'tool',
        text: isZh ? '正在整理低门槛高转化起步方向…' : 'Drafting high-impact starter directions…',
        createdAt: now + 10,
        status: 'streaming',
        toolEvent: {
          callId: 'instant-step-1',
          tool: 'starter_ideas',
          label: isZh ? '正在整理 3 个 2 分钟就能出成品的低门槛方向…' : 'Curating 3 quick, high-impact starter ideas…',
          status: 'running',
          startedAt: now,
        },
      });
    } else {
      messages.push({
        id: 'instant-assistant-1',
        role: 'assistant',
        text: isZh ? variant.replyZh : variant.replyEn,
        createdAt: now + 450,
        status: 'completed',
        choiceCard: buildLayerAChoiceCard(match, variant, isZh, isGuest),
      });
    }
  } else {
    const stepLabel = isZh ? d.stepZh : d.stepEn;
    messages.push({
      id: 'instant-tool-1',
      role: 'tool',
      text: stepLabel,
      createdAt: now + 10,
      status: phase === 'loading' ? 'streaming' : 'completed',
      toolEvent: {
        callId: 'instant-step-1',
        tool: d.kind === 'design' ? 'openmotion_design_preview' : d.kind === 'motion' ? 'openmotion_motion_preview' : 'openmotion_game_preview',
        label: stepLabel,
        status: phase === 'loading' ? 'running' : 'completed',
        startedAt: now,
        ...(phase === 'ready' ? { finishedAt: now + 520 } : {}),
        ...(artifact ? { artifactId: artifact.id } : {}),
      },
    });
    if (phase === 'ready') {
      messages.push({
        id: 'instant-assistant-1',
        role: 'assistant',
        text: isZh ? d.replyZh : d.replyEn,
        createdAt: now + 650,
        status: 'completed',
        ...(artifact ? { artifactIds: [artifact.id] } : {}),
        choiceCard: buildLayerBChoiceCard(match, isZh, isGuest),
      });
    }
  }

  return {
    id: INSTANT_STARTER_CHAT_ID,
    title: promptText.slice(0, 48),
    intent: d.intent,
    engine: 'OpenDesign',
    permissionMode: 'on-request',
    createdAt: now,
    updatedAt: now + (phase === 'ready' ? 650 : 10),
    state: phase === 'loading' ? 'running' : 'idle',
    messages,
    artifacts: artifact ? [artifact] : [],
    ...(artifact ? { activeArtifactId: artifact.id } : {}),
    approvals: [],
  };
}

/** Optional attachment context when handing off a Layer-B instant preview into real generation. */
export function buildInstantStarterTemplateAttachment(
  handoff: InstantStarterHandoff,
): SuperAgentResourceAttachment | null {
  if (!handoff.projectTemplate) return null;
  if (handoff.projectTemplate.kind === 'design-template') {
    return {
      id: handoff.projectTemplate.id,
      kind: 'design-template',
      title: handoff.projectTemplate.title,
      scenario: handoff.projectTemplate.scenario,
    };
  }
  return {
    id: handoff.projectTemplate.id,
    kind: 'motion-template',
    title: handoff.projectTemplate.title,
  };
}
