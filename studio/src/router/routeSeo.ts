import { pageMetadata } from '../../../packages/design-system/metadata.js';
import type { Locale } from '../i18n/manifest';
import type { WorkspacePage } from '../motion/workspacePageRouting';

export type ResolvedRouteMetadata = {
  title: string;
  description: string;
  keywords: string;
  ogTitle: string;
  ogDescription: string;
  twitterTitle: string;
  twitterDescription: string;
};

type LocalizedCopy = {
  en: { title: string; ossDescription: string; cloudDescription: string; ossKeywords: string; cloudKeywords: string };
  'zh-CN': { title: string; ossDescription: string; cloudDescription: string; ossKeywords: string; cloudKeywords: string };
  ja: { title: string; ossDescription: string; cloudDescription: string; ossKeywords: string; cloudKeywords: string };
};

const ROUTE_COPY: Record<string, LocalizedCopy> = {
  agent: {
    en: {
      title: 'Super Agent — OpenDesign | Open. by design',
      ossDescription: 'Create designs, websites, slides, videos, audio, and playable games in one conversation with OpenDesign Super Agent — the open-source full-stack AI-native creative suite.',
      cloudDescription: 'Create designs, websites, slides, videos, audio, and playable games in one conversation with OpenDesign Super Agent — the full-stack AI-native creative suite.',
      ossKeywords: 'OpenDesign Super Agent, Open. by design, AI creative agent, full-stack AI-native creative suite, open-source Figma, open-source Higgsfield, open-source Claude Design, open-source LibTV',
      cloudKeywords: 'OpenDesign Super Agent, Open. by design, AI creative agent, full-stack AI-native creative suite',
    },
    'zh-CN': {
      title: 'Super Agent — OpenDesign | Open. by design',
      ossDescription: '在 OpenDesign Super Agent 中用一句话创作设计、网页、PPT、视频、音频与可玩游戏 — 一站式开源全栈 AI 原生创意套件。',
      cloudDescription: '在 OpenDesign Super Agent 中用一句话创作设计、网页、PPT、视频、音频与可玩游戏 — 一站式全栈 AI 原生创意套件。',
      ossKeywords: 'OpenDesign Super Agent, Open. by design, AI 创意智能体, 全栈 AI 原生创意套件, 开源 Figma, 开源 Higgsfield, 开源 Claude Design, 开源 LibTV',
      cloudKeywords: 'OpenDesign Super Agent, Open. by design, AI 创意智能体, 全栈 AI 原生创意套件',
    },
    ja: {
      title: 'Super Agent — OpenDesign | Open. by design',
      ossDescription: 'OpenDesign Super Agent でデザイン・Web・スライド・動画・音声・遊べるゲームを一つの会話で制作。オープンソースのフルスタック AI ネイティブ・クリエイティブスイート。',
      cloudDescription: 'OpenDesign Super Agent でデザイン・Web・スライド・動画・音声・遊べるゲームを一つの会話で制作。フルスタック AI ネイティブ・クリエイティブスイート。',
      ossKeywords: 'OpenDesign Super Agent, Open. by design, AI クリエイティブエージェント, フルスタック AI ネイティブクリエイティブスイート, オープンソース Figma, オープンソース Higgsfield',
      cloudKeywords: 'OpenDesign Super Agent, Open. by design, AI クリエイティブエージェント, フルスタック AI ネイティブクリエイティブスイート',
    },
  },
  odi: {
    en: {
      title: 'Odi · Personal AI Creative Agent — OpenDesign',
      ossDescription: 'Meet Odi, your Personal AI Creative Agent across Web, Desktop, MCP, and messaging apps inside OpenDesign — the open-source full-stack AI-native creative suite.',
      cloudDescription: 'Meet Odi, your Personal AI Creative Agent across Web, Desktop, MCP, and messaging apps inside OpenDesign — the full-stack AI-native creative suite.',
      ossKeywords: 'Odi, OpenDesign Personal Agent, Open. by design, AI creative agent, Feishu bot, WeChat bot, Discord bot, Slack bot, open-source AI creative suite',
      cloudKeywords: 'Odi, OpenDesign Personal Agent, Open. by design, AI creative agent, Feishu bot, WeChat bot, Discord bot, Slack bot',
    },
    'zh-CN': {
      title: 'Odi · 个人 AI 创意智能体 — OpenDesign',
      ossDescription: '认识 Odi：连接网页端、桌面端、MCP 与多渠道机器人的个人 AI 创意智能体，来自 OpenDesign — 一站式开源全栈 AI 原生创意套件。',
      cloudDescription: '认识 Odi：连接网页端、桌面端、MCP 与多渠道机器人的个人 AI 创意智能体，来自 OpenDesign — 一站式全栈 AI 原生创意套件。',
      ossKeywords: 'Odi, 欧滴, OpenDesign 个人助手, Open. by design, AI 创意智能体, 飞书机器人, 微信机器人, Discord 机器人, Slack 机器人',
      cloudKeywords: 'Odi, 欧滴, OpenDesign 个人助手, Open. by design, AI 创意智能体, 飞书机器人, 微信机器人, Discord 机器人, Slack 机器人',
    },
    ja: {
      title: 'Odi · パーソナル AI クリエイティブエージェント — OpenDesign',
      ossDescription: 'Web・デスクトップ・MCP・メッセージングアプリをつなぐパーソナル AI クリエイティブエージェント Odi。オープンソースのフルスタック AI ネイティブ・クリエイティブスイート OpenDesign。',
      cloudDescription: 'Web・デスクトップ・MCP・メッセージングアプリをつなぐパーソナル AI クリエイティブエージェント Odi。フルスタック AI ネイティブ・クリエイティブスイート OpenDesign。',
      ossKeywords: 'Odi, OpenDesign パーソナルエージェント, Open. by design, AI クリエイティブエージェント, 飛書ボット, WeChat ボット, Discord ボット, Slack ボット',
      cloudKeywords: 'Odi, OpenDesign パーソナルエージェント, Open. by design, AI クリエイティブエージェント, 飛書ボット, WeChat ボット, Discord ボット, Slack ボット',
    },
  },
  channels: {
    en: {
      title: 'Channels · Feishu, WeChat, Discord & Slack Bots — OpenDesign',
      ossDescription: 'Connect Feishu / Lark, WeChat, Discord, QQ, Telegram, and Slack to Odi and OpenDesign Super Agent — create, publish live links, and collaborate from any chat app.',
      cloudDescription: 'Connect Feishu / Lark, WeChat, Discord, QQ, Telegram, and Slack to Odi and OpenDesign Super Agent — create, publish live links, and collaborate from any chat app.',
      ossKeywords: 'OpenDesign Channels, Feishu bot, Lark bot, WeChat iLink bot, Discord bot, Slack bot, Telegram bot, QQ bot, AI creative agent gateway',
      cloudKeywords: 'OpenDesign Channels, Feishu bot, Lark bot, WeChat iLink bot, Discord bot, Slack bot, Telegram bot, QQ bot',
    },
    'zh-CN': {
      title: '渠道 · 飞书、微信、Discord 与 Slack 机器人 — OpenDesign',
      ossDescription: '一键接入飞书 / Lark、微信、Discord、QQ、Telegram 与 Slack，在常用聊天工具中调用 Odi 与 OpenDesign Super Agent 完成创作、发布与协作。',
      cloudDescription: '一键接入飞书 / Lark、微信、Discord、QQ、Telegram 与 Slack，在常用聊天工具中调用 Odi 与 OpenDesign Super Agent 完成创作、发布与协作。',
      ossKeywords: 'OpenDesign 渠道, 飞书机器人, 微信机器人, Discord 机器人, Slack 机器人, Telegram 机器人, QQ 机器人, 多渠道 AI 网关',
      cloudKeywords: 'OpenDesign 渠道, 飞书机器人, 微信机器人, Discord 机器人, Slack 机器人, Telegram 机器人, QQ 机器人',
    },
    ja: {
      title: 'チャネル · Feishu・WeChat・Discord・Slack ボット — OpenDesign',
      ossDescription: 'Feishu / Lark・WeChat・Discord・QQ・Telegram・Slack を Odi と OpenDesign Super Agent に接続し、チャットから制作・公開・コラボレーション。',
      cloudDescription: 'Feishu / Lark・WeChat・Discord・QQ・Telegram・Slack を Odi と OpenDesign Super Agent に接続し、チャットから制作・公開・コラボレーション。',
      ossKeywords: 'OpenDesign チャネル, Feishu ボット, WeChat ボット, Discord ボット, Slack ボット, Telegram ボット, QQ ボット',
      cloudKeywords: 'OpenDesign チャネル, Feishu ボット, WeChat ボット, Discord ボット, Slack ボット, Telegram ボット, QQ ボット',
    },
  },
  design: {
    en: {
      title: 'Design Studio — OpenDesign | Open. by design',
      ossDescription: 'Open-source Figma & Claude Design alternative for AI-native UI prototypes, websites, posters, brand kits, and 16:9 slide decks inside OpenDesign.',
      cloudDescription: 'AI-native Design Studio for UI prototypes, websites, posters, brand kits, and 16:9 slide decks inside OpenDesign.',
      ossKeywords: 'OpenDesign Design Studio, open-source Figma, open-source Claude Design, AI website builder, AI slide deck, AI poster design, Brand Kit',
      cloudKeywords: 'OpenDesign Design Studio, AI website builder, AI slide deck, AI poster design, UI prototype, Brand Kit',
    },
    'zh-CN': {
      title: 'Design Studio — OpenDesign | Open. by design',
      ossDescription: '开源版 Figma 与 Claude Design：在 OpenDesign Design Studio 中用 AI 一站式创作交互原型、网页、海报、品牌规范与 16:9 PPT。',
      cloudDescription: 'OpenDesign Design Studio：用 AI 一站式创作交互原型、网页、海报、品牌规范与 16:9 PPT。',
      ossKeywords: 'OpenDesign Design Studio, 开源 Figma, 开源 Claude Design, AI 网页设计, AI PPT, AI 海报, 品牌视觉',
      cloudKeywords: 'OpenDesign Design Studio, AI 网页设计, AI PPT, AI 海报, 交互原型, 品牌视觉',
    },
    ja: {
      title: 'Design Studio — OpenDesign | Open. by design',
      ossDescription: 'オープンソース版 Figma・Claude Design。OpenDesign Design Studio で UI プロトタイプ、Web サイト、ポスター、ブランドキット、スライドを AI で制作。',
      cloudDescription: 'OpenDesign Design Studio で UI プロトタイプ、Web サイト、ポスター、ブランドキット、スライドを AI で制作。',
      ossKeywords: 'OpenDesign Design Studio, オープンソース Figma, オープンソース Claude Design, AI Web デザイン, AI スライド, AI ポスター',
      cloudKeywords: 'OpenDesign Design Studio, AI Web デザイン, AI スライド, AI ポスター',
    },
  },
  game: {
    en: {
      title: 'Game Studio — OpenDesign | Open. by design',
      ossDescription: 'Build, remix, playtest, and publish playable 2D and 3D browser games with AI Agents inside OpenDesign Game Studio (OpenGame).',
      cloudDescription: 'Build, remix, playtest, and publish playable 2D and 3D browser games with AI Agents inside OpenDesign Game Studio.',
      ossKeywords: 'OpenDesign Game Studio, OpenGame, open-source AI game studio, AI game generator, HTML5 games, Three.js games, playable ads',
      cloudKeywords: 'OpenDesign Game Studio, AI game generator, HTML5 games, Three.js games, playable ads',
    },
    'zh-CN': {
      title: 'Game Studio — OpenDesign | Open. by design',
      ossDescription: '在 OpenDesign Game Studio（OpenGame）中用 AI Agent 创作、二创、自动试玩并发布可玩的 2D/3D 浏览器游戏与小游戏。',
      cloudDescription: '在 OpenDesign Game Studio 中用 AI Agent 创作、二创、自动试玩并发布可玩的 2D/3D 浏览器游戏与小游戏。',
      ossKeywords: 'OpenDesign Game Studio, OpenGame, 开源 AI 游戏工作室, AI 游戏生成, HTML5 游戏, 3D 游戏, 试玩广告',
      cloudKeywords: 'OpenDesign Game Studio, AI 游戏生成, HTML5 游戏, 3D 游戏, 试玩广告',
    },
    ja: {
      title: 'Game Studio — OpenDesign | Open. by design',
      ossDescription: 'OpenDesign Game Studio（OpenGame）で AI エージェントと遊べる 2D・3D ブラウザゲームを制作・リミックス・テスト・公開。',
      cloudDescription: 'OpenDesign Game Studio で AI エージェントと遊べる 2D・3D ブラウザゲームを制作・リミックス・テスト・公開。',
      ossKeywords: 'OpenDesign Game Studio, OpenGame, オープンソース AI ゲームスタジオ, AI ゲーム生成, HTML5 ゲーム',
      cloudKeywords: 'OpenDesign Game Studio, AI ゲーム生成, HTML5 ゲーム',
    },
  },
  motion: {
    en: {
      title: 'Motion Studio — OpenDesign | Open. by design',
      ossDescription: 'Open-source Higgsfield & LibTV alternative for AI video, editable motion graphics, voiceovers, and soundtracks on an AI-native timeline.',
      cloudDescription: 'AI-native Motion Studio for cinema video, editable motion graphics, voiceovers, and soundtracks on a live timeline.',
      ossKeywords: 'OpenDesign Motion Studio, OpenMotion, open-source Higgsfield, open-source LibTV, AI video editor, motion graphics, AI audio',
      cloudKeywords: 'OpenDesign Motion Studio, AI video editor, motion graphics, AI cinema, AI audio',
    },
    'zh-CN': {
      title: 'Motion Studio — OpenDesign | Open. by design',
      ossDescription: '开源版 Higgsfield 与 LibTV：在 OpenDesign Motion Studio 的 AI 原生时间线上创作影视视频、可编辑动效、配音与配乐。',
      cloudDescription: 'OpenDesign Motion Studio：在 AI 原生时间线上创作影视视频、可编辑动效、配音与配乐。',
      ossKeywords: 'OpenDesign Motion Studio, OpenMotion, 开源 Higgsfield, 开源 LibTV, AI 视频编辑, 动态设计, AI 音频',
      cloudKeywords: 'OpenDesign Motion Studio, AI 视频编辑, 动态设计, AI 音频',
    },
    ja: {
      title: 'Motion Studio — OpenDesign | Open. by design',
      ossDescription: 'オープンソース版 Higgsfield・LibTV。OpenDesign Motion Studio の AI ネイティブなタイムラインで動画、編集可能なモーショングラフィックス、音声・音楽を制作。',
      cloudDescription: 'OpenDesign Motion Studio の AI ネイティブなタイムラインで動画、編集可能なモーショングラフィックス、音声・音楽を制作。',
      ossKeywords: 'OpenDesign Motion Studio, OpenMotion, オープンソース Higgsfield, オープンソース LibTV, AI 動画編集, モーショングラフィックス',
      cloudKeywords: 'OpenDesign Motion Studio, AI 動画編集, モーショングラフィックス',
    },
  },
  mcp: {
    en: {
      title: 'MCP · Connect Any AI Agent — OpenDesign',
      ossDescription: 'Connect Claude Code, Codex, Cursor, DeepSeek, or any MCP client to OpenDesign — the open-source full-stack AI-native creative suite.',
      cloudDescription: 'Connect Claude Code, Codex, Cursor, DeepSeek, or any MCP client to OpenDesign — the full-stack AI-native creative suite.',
      ossKeywords: 'OpenDesign MCP, connect AI agent, Claude Code MCP, Codex MCP, Cursor MCP, DeepSeek MCP, opendesign_* tools',
      cloudKeywords: 'OpenDesign MCP, connect AI agent, Claude Code MCP, Codex MCP, Cursor MCP, DeepSeek MCP',
    },
    'zh-CN': {
      title: 'MCP · 连接任意 AI Agent — OpenDesign',
      ossDescription: '通过 MCP 将 Claude Code、Codex、Cursor、DeepSeek 等任意客户端接入 OpenDesign — 一站式开源全栈 AI 原生创意套件。',
      cloudDescription: '通过 MCP 将 Claude Code、Codex、Cursor、DeepSeek 等任意客户端接入 OpenDesign — 一站式全栈 AI 原生创意套件。',
      ossKeywords: 'OpenDesign MCP, 连接 AI Agent, Claude Code MCP, Codex MCP, Cursor MCP, DeepSeek MCP',
      cloudKeywords: 'OpenDesign MCP, 连接 AI Agent, Claude Code MCP, Codex MCP, Cursor MCP, DeepSeek MCP',
    },
    ja: {
      title: 'MCP · あらゆる AI エージェントを接続 — OpenDesign',
      ossDescription: 'Claude Code・Codex・Cursor・DeepSeek などの MCP クライアントを、オープンソースのフルスタック AI ネイティブ・クリエイティブスイート OpenDesign に接続。',
      cloudDescription: 'Claude Code・Codex・Cursor・DeepSeek などの MCP クライアントを、フルスタック AI ネイティブ・クリエイティブスイート OpenDesign に接続。',
      ossKeywords: 'OpenDesign MCP, AI エージェント接続, Claude Code MCP, Codex MCP, Cursor MCP',
      cloudKeywords: 'OpenDesign MCP, AI エージェント接続, Claude Code MCP, Codex MCP, Cursor MCP',
    },
  },
  assets: {
    en: {
      title: 'Library & Brand Kits — OpenDesign',
      ossDescription: 'Manage reusable images, videos, audio, 3D assets, and Brand Kits across OpenDesign studios.',
      cloudDescription: 'Manage reusable images, videos, audio, 3D assets, and Brand Kits across OpenDesign studios.',
      ossKeywords: 'OpenDesign Library, Brand Kits, AI asset library, reusable media, Open. by design',
      cloudKeywords: 'OpenDesign Library, Brand Kits, AI asset library, reusable media',
    },
    'zh-CN': {
      title: '资源库与品牌规范 — OpenDesign',
      ossDescription: '在 OpenDesign 各工作台之间统一管理可复用的图片、视频、音频、3D 素材与品牌规范（Brand Kit）。',
      cloudDescription: '在 OpenDesign 各工作台之间统一管理可复用的图片、视频、音频、3D 素材与品牌规范（Brand Kit）。',
      ossKeywords: 'OpenDesign 资源库, 品牌规范, Brand Kit, AI 素材库, Open. by design',
      cloudKeywords: 'OpenDesign 资源库, 品牌规范, Brand Kit, AI 素材库',
    },
    ja: {
      title: 'ライブラリ & ブランドキット — OpenDesign',
      ossDescription: 'OpenDesign の各スタジオ間で画像・動画・音声・3D 素材とブランドキットを一元管理。',
      cloudDescription: 'OpenDesign の各スタジオ間で画像・動画・音声・3D 素材とブランドキットを一元管理。',
      ossKeywords: 'OpenDesign ライブラリ, ブランドキット, AI 素材ライブラリ',
      cloudKeywords: 'OpenDesign ライブラリ, ブランドキット, AI 素材ライブラリ',
    },
  },
  skills: {
    en: {
      title: 'Skills & Plugins — OpenDesign',
      ossDescription: 'Browse curated Skills, creative workflows, and plugins that extend OpenDesign across design, video, audio, and game creation.',
      cloudDescription: 'Browse curated Skills, creative workflows, and plugins that extend OpenDesign across design, video, audio, and game creation.',
      ossKeywords: 'OpenDesign Skills, OpenDesign Plugins, AI creative workflows, Open. by design',
      cloudKeywords: 'OpenDesign Skills, OpenDesign Plugins, AI creative workflows',
    },
    'zh-CN': {
      title: 'Skills 与插件 — OpenDesign',
      ossDescription: '探索可扩展 OpenDesign 设计、视频、音频与游戏创作能力的精选 Skills、工作流与插件。',
      cloudDescription: '探索可扩展 OpenDesign 设计、视频、音频与游戏创作能力的精选 Skills、工作流与插件。',
      ossKeywords: 'OpenDesign Skills, OpenDesign 插件, AI 创意工作流, Open. by design',
      cloudKeywords: 'OpenDesign Skills, OpenDesign 插件, AI 创意工作流',
    },
    ja: {
      title: 'スキル & プラグイン — OpenDesign',
      ossDescription: 'デザイン・動画・音声・ゲーム制作を拡張する OpenDesign の厳選スキル・ワークフロー・プラグイン。',
      cloudDescription: 'デザイン・動画・音声・ゲーム制作を拡張する OpenDesign の厳選スキル・ワークフロー・プラグイン。',
      ossKeywords: 'OpenDesign スキル, OpenDesign プラグイン, AI クリエイティブワークフロー',
      cloudKeywords: 'OpenDesign スキル, OpenDesign プラグイン, AI クリエイティブワークフロー',
    },
  },
  settings: {
    en: {
      title: 'Settings — OpenDesign',
      ossDescription: 'Configure models, account, appearance, privacy, and workspace preferences for OpenDesign.',
      cloudDescription: 'Configure models, account, appearance, privacy, and workspace preferences for OpenDesign.',
      ossKeywords: 'OpenDesign Settings, AI model providers, workspace preferences',
      cloudKeywords: 'OpenDesign Settings, AI model providers, workspace preferences',
    },
    'zh-CN': {
      title: '设置 — OpenDesign',
      ossDescription: '管理 OpenDesign 的模型、账号、外观、隐私与工作区偏好设置。',
      cloudDescription: '管理 OpenDesign 的模型、账号、外观、隐私与工作区偏好设置。',
      ossKeywords: 'OpenDesign 设置, 模型配置, 工作区偏好',
      cloudKeywords: 'OpenDesign 设置, 模型配置, 工作区偏好',
    },
    ja: {
      title: '設定 — OpenDesign',
      ossDescription: 'OpenDesign のモデル・アカウント・外観・プライバシー・ワークスペース設定を管理。',
      cloudDescription: 'OpenDesign のモデル・アカウント・外観・プライバシー・ワークスペース設定を管理。',
      ossKeywords: 'OpenDesign 設定, モデルプロバイダー, ワークスペース設定',
      cloudKeywords: 'OpenDesign 設定, モデルプロバイダー, ワークスペース設定',
    },
  },
};

function selectRouteKey(page: WorkspacePage): string | null {
  if (page.settings === 'odi') return 'odi';
  if (page.settings === 'channels') return 'channels';
  if (page.settings === 'mcp') return 'mcp';
  if (page.settings === 'brand-kit') return 'assets';
  if (page.settings) return 'settings';
  if (page.specialty?.id === 'game' || (page.superAgent && page.superAgentMode === 'game')) return 'game';
  if (page.designScene || (page.superAgent && page.superAgentMode === 'design')) return 'design';
  if (page.motion || page.cinemaLanding || (page.superAgent && page.superAgentMode === 'motion')) return 'motion';
  if (page.studio) {
    const id = page.studio.studio.id;
    if (id === 'game') return 'game';
    if (id === 'design') return 'design';
    return 'motion';
  }
  if (page.superAgent) return 'agent';
  if (page.assets) return 'assets';
  if (page.skills || page.plugins) return 'skills';
  if (page.explore || page.notFound) return null;
  return 'motion';
}

export function resolveRouteMetadata(
  page: WorkspacePage,
  locale: Locale,
  cloudDiskless: boolean,
): ResolvedRouteMetadata {
  const base = pageMetadata(locale, cloudDiskless);
  const routeKey = selectRouteKey(page);
  if (!routeKey) {
    return {
      title: base.title,
      description: base.name.description,
      keywords: base.name.keywords,
      ogTitle: base.property['og:title'],
      ogDescription: base.property['og:description'],
      twitterTitle: base.name['twitter:title'],
      twitterDescription: base.name['twitter:description'],
    };
  }
  const bundle = ROUTE_COPY[routeKey];
  const localized = locale === 'zh-CN' ? bundle['zh-CN'] : locale === 'ja' ? bundle.ja : bundle.en;
  const description = cloudDiskless ? localized.cloudDescription : localized.ossDescription;
  const keywords = cloudDiskless ? localized.cloudKeywords : localized.ossKeywords;
  return {
    title: localized.title,
    description,
    keywords,
    ogTitle: localized.title,
    ogDescription: description,
    twitterTitle: localized.title,
    twitterDescription: description,
  };
}

function setMetaTag(attribute: 'name' | 'property', key: string, value: string): void {
  let element = document.head.querySelector<HTMLMetaElement>(`meta[${attribute}="${key}"]`);
  if (!element) {
    element = document.createElement('meta');
    element.setAttribute(attribute, key);
    document.head.append(element);
  }
  element.content = value;
}

export function applyDocumentMetadata(meta: ResolvedRouteMetadata): void {
  if (typeof document === 'undefined' || !document.head) return;
  document.title = meta.title;
  setMetaTag('name', 'description', meta.description);
  setMetaTag('name', 'keywords', meta.keywords);
  setMetaTag('name', 'twitter:title', meta.twitterTitle);
  setMetaTag('name', 'twitter:description', meta.twitterDescription);
  setMetaTag('property', 'og:title', meta.ogTitle);
  setMetaTag('property', 'og:description', meta.ogDescription);
}
