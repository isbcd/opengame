import { brand, designSystemAsset } from './index.js';

// Product copy only: never derive share metadata from a project, session or local URL.
const copy = {
  en: {
    ossDescription: 'Open. by design — the open-source full-stack AI-native creative suite (open-source Higgsfield, Figma, Claude Design & LibTV). Create designs, websites, slides, videos, audio, and playable games with AI Agents, MCP, and chat channels.',
    cloudDescription: 'Open. by design — the full-stack AI-native creative suite. Create designs, websites, slides, videos, audio, and playable games with AI Agents, MCP, and chat channels.',
    ossKeywords: 'OpenDesign, Open. by design, full-stack AI-native creative suite, open-source Higgsfield, open-source Figma, open-source Claude Design, open-source LibTV, AI Design Studio, AI Video Studio, AI Game Studio, Super Agent, Odi, MCP',
    cloudKeywords: 'OpenDesign, Open. by design, full-stack AI-native creative suite, AI Design Studio, AI Video Studio, AI Game Studio, Super Agent, Odi, MCP, chat channels',
    ogLocale: 'en_US',
  },
  'zh-CN': {
    ossDescription: 'Open. by design — 一站式开源全栈 AI 原生创意套件（开源版 Higgsfield、Figma、Claude Design 与 LibTV）。通过 AI Agent、MCP 与多渠道机器人，一站式创作设计、网页、PPT、视频、音频与可玩游戏。',
    cloudDescription: 'Open. by design — 一站式全栈 AI 原生创意套件。通过 AI Agent、MCP 与多渠道机器人，一站式创作设计、网页、PPT、视频、音频与可玩游戏。',
    ossKeywords: 'OpenDesign, Open. by design, 全栈 AI 原生创意套件, 开源 Higgsfield, 开源 Figma, 开源 Claude Design, 开源 LibTV, AI 设计工作室, AI 视频工作室, AI 游戏工作室, Super Agent, Odi, MCP',
    cloudKeywords: 'OpenDesign, Open. by design, 全栈 AI 原生创意套件, AI 设计工作室, AI 视频工作室, AI 游戏工作室, Super Agent, Odi, MCP, 多渠道机器人',
    ogLocale: 'zh_CN',
  },
  ja: {
    ossDescription: 'Open. by design — オープンソースのフルスタック AI ネイティブ・クリエイティブスイート（オープンソース版 Higgsfield、Figma、Claude Design、LibTV）。AI エージェント、MCP、チャットチャネルでデザイン、Web、スライド、動画、音声、遊べるゲームを一括制作。',
    cloudDescription: 'Open. by design — フルスタック AI ネイティブ・クリエイティブスイート。AI エージェント、MCP、チャットチャネルでデザイン、Web、スライド、動画、音声、遊べるゲームを一括制作。',
    ossKeywords: 'OpenDesign, Open. by design, フルスタック AI ネイティブクリエイティブスイート, オープンソース Higgsfield, オープンソース Figma, オープンソース Claude Design, オープンソース LibTV, AI デザインスタジオ, AI 動画スタジオ, AI ゲームスタジオ, Super Agent, Odi, MCP',
    cloudKeywords: 'OpenDesign, Open. by design, フルスタック AI ネイティブクリエイティブスイート, AI デザインスタジオ, AI 動画スタジオ, AI ゲームスタジオ, Super Agent, Odi, MCP',
    ogLocale: 'ja_JP',
  },
  ko: {
    ossDescription: 'Open. by design — 오픈소스 풀스택 AI 네이티브 크리에이티브 스위트(오픈소스 Higgsfield, Figma, Claude Design, LibTV). AI 에이전트, MCP, 메시징 채널로 디자인, 웹사이트, 슬라이드, 영상, 오디오, 플레이 가능한 게임을 한곳에서 만드세요.',
    cloudDescription: 'Open. by design — 풀스택 AI 네이티브 크리에이티브 스위트. AI 에이전트, MCP, 메시징 채널로 디자인, 웹사이트, 슬라이드, 영상, 오디오, 플레이 가능한 게임을 한곳에서 만드세요.',
    ossKeywords: 'OpenDesign, Open. by design, 풀스택 AI 네이티브 크리에이티브 스위트, 오픈소스 Higgsfield, 오픈소스 Figma, 오픈소스 Claude Design, 오픈소스 LibTV, AI 디자인 스튜디오, AI 비디오 스튜디오, AI 게임 스튜디오, Super Agent, Odi, MCP',
    cloudKeywords: 'OpenDesign, Open. by design, 풀스택 AI 네이티브 크리에이티브 스위트, AI 디자인 스튜디오, AI 비디오 스튜디오, AI 게임 스튜디오, Super Agent, Odi, MCP',
    ogLocale: 'ko_KR',
  },
  de: {
    ossDescription: 'Open. by design — die Open-Source Full-Stack AI-native Creative Suite (Open-Source Higgsfield, Figma, Claude Design & LibTV). Erstelle Designs, Websites, Präsentationen, Videos, Audio und spielbare Games mit KI-Agenten, MCP und Chat-Kanälen.',
    cloudDescription: 'Open. by design — die Full-Stack AI-native Creative Suite. Erstelle Designs, Websites, Präsentationen, Videos, Audio und spielbare Games mit KI-Agenten, MCP und Chat-Kanälen.',
    ossKeywords: 'OpenDesign, Open. by design, Full-Stack AI-native Creative Suite, Open-Source Higgsfield, Open-Source Figma, Open-Source Claude Design, Open-Source LibTV, KI Design Studio, KI Video Studio, KI Game Studio, Super Agent, Odi, MCP',
    cloudKeywords: 'OpenDesign, Open. by design, Full-Stack AI-native Creative Suite, KI Design Studio, KI Video Studio, KI Game Studio, Super Agent, Odi, MCP',
    ogLocale: 'de_DE',
  },
  fr: {
    ossDescription: 'Open. by design — la suite créative full-stack AI-native open-source (Higgsfield, Figma, Claude Design et LibTV open-source). Créez designs, sites web, présentations, vidéos, audio et jeux jouables avec des agents IA, MCP et canaux de messagerie.',
    cloudDescription: 'Open. by design — la suite créative full-stack AI-native. Créez designs, sites web, présentations, vidéos, audio et jeux jouables avec des agents IA, MCP et canaux de messagerie.',
    ossKeywords: 'OpenDesign, Open. by design, suite créative full-stack AI-native, Higgsfield open-source, Figma open-source, Claude Design open-source, LibTV open-source, studio design IA, studio vidéo IA, studio jeu IA, Super Agent, Odi, MCP',
    cloudKeywords: 'OpenDesign, Open. by design, suite créative full-stack AI-native, studio design IA, studio vidéo IA, studio jeu IA, Super Agent, Odi, MCP',
    ogLocale: 'fr_FR',
  },
  ru: {
    ossDescription: 'Open. by design — открытый полностековый AI-нативный креативный пакет (открытая альтернатива Higgsfield, Figma, Claude Design и LibTV). Создавайте дизайн, сайты, презентации, видео, аудио и игры с ИИ-агентами, MCP и каналами сообщений.',
    cloudDescription: 'Open. by design — полностековый AI-нативный креативный пакет. Создавайте дизайн, сайты, презентации, видео, аудио и игры с ИИ-агентами, MCP и каналами сообщений.',
    ossKeywords: 'OpenDesign, Open. by design, полностековый AI-нативный креативный пакет, открытый Higgsfield, открытый Figma, открытый Claude Design, открытый LibTV, AI студия дизайна, AI видеостудия, AI игровая студия, Super Agent, Odi, MCP',
    cloudKeywords: 'OpenDesign, Open. by design, полностековый AI-нативный креативный пакет, AI студия дизайна, AI видеостудия, AI игровая студия, Super Agent, Odi, MCP',
    ogLocale: 'ru_RU',
  },
  es: {
    ossDescription: 'Open. by design — la suite creativa full-stack AI-native de código abierto (alternativa abierta a Higgsfield, Figma, Claude Design y LibTV). Crea diseños, sitios web, presentaciones, vídeos, audio y juegos jugables con agentes de IA, MCP y canales de chat.',
    cloudDescription: 'Open. by design — la suite creativa full-stack AI-native. Crea diseños, sitios web, presentaciones, vídeos, audio y juegos jugables con agentes de IA, MCP y canales de chat.',
    ossKeywords: 'OpenDesign, Open. by design, suite creativa full-stack AI-native, Higgsfield código abierto, Figma código abierto, Claude Design código abierto, LibTV código abierto, estudio de diseño IA, estudio de vídeo IA, estudio de juegos IA, Super Agent, Odi, MCP',
    cloudKeywords: 'OpenDesign, Open. by design, suite creativa full-stack AI-native, estudio de diseño IA, estudio de vídeo IA, estudio de juegos IA, Super Agent, Odi, MCP',
    ogLocale: 'es_ES',
  },
  'pt-BR': {
    ossDescription: 'Open. by design — a suíte criativa full-stack AI-native open-source (alternativa aberta ao Higgsfield, Figma, Claude Design e LibTV). Crie designs, sites, apresentações, vídeos, áudio e jogos jogáveis com agentes de IA, MCP e canais de chat.',
    cloudDescription: 'Open. by design — a suíte criativa full-stack AI-native. Crie designs, sites, apresentações, vídeos, áudio e jogos jogáveis com agentes de IA, MCP e canais de chat.',
    ossKeywords: 'OpenDesign, Open. by design, suíte criativa full-stack AI-native, Higgsfield open-source, Figma open-source, Claude Design open-source, LibTV open-source, estúdio de design IA, estúdio de vídeo IA, estúdio de jogos IA, Super Agent, Odi, MCP',
    cloudKeywords: 'OpenDesign, Open. by design, suíte criativa full-stack AI-native, estúdio de design IA, estúdio de vídeo IA, estúdio de jogos IA, Super Agent, Odi, MCP',
    ogLocale: 'pt_BR',
  },
  it: {
    ossDescription: 'Open. by design — la suite creativa full-stack AI-native open-source (alternativa open-source a Higgsfield, Figma, Claude Design e LibTV). Crea design, siti web, presentazioni, video, audio e giochi giocabili con agenti IA, MCP e canali chat.',
    cloudDescription: 'Open. by design — la suite creativa full-stack AI-native. Crea design, siti web, presentazioni, video, audio e giochi giocabili con agenti IA, MCP e canali chat.',
    ossKeywords: 'OpenDesign, Open. by design, suite creativa full-stack AI-native, Higgsfield open-source, Figma open-source, Claude Design open-source, LibTV open-source, studio design IA, studio video IA, studio giochi IA, Super Agent, Odi, MCP',
    cloudKeywords: 'OpenDesign, Open. by design, suite creativa full-stack AI-native, studio design IA, studio video IA, studio giochi IA, Super Agent, Odi, MCP',
    ogLocale: 'it_IT',
  },
  tr: {
    ossDescription: 'Open. by design — açık kaynaklı tam yığın AI yerel yaratıcı paket (açık kaynak Higgsfield, Figma, Claude Design ve LibTV). Yapay zekâ ajanları, MCP ve sohbet kanallarıyla tasarım, web sitesi, sunum, video, ses ve oynanabilir oyunlar oluşturun.',
    cloudDescription: 'Open. by design — tam yığın AI yerel yaratıcı paket. Yapay zekâ ajanları, MCP ve sohbet kanallarıyla tasarım, web sitesi, sunum, video, ses ve oynanabilir oyunlar oluşturun.',
    ossKeywords: 'OpenDesign, Open. by design, tam yığın AI yerel yaratıcı paket, açık kaynak Higgsfield, açık kaynak Figma, açık kaynak Claude Design, açık kaynak LibTV, AI tasarım stüdyosu, AI video stüdyosu, AI oyun stüdyosu, Super Agent, Odi, MCP',
    cloudKeywords: 'OpenDesign, Open. by design, tam yığın AI yerel yaratıcı paket, AI tasarım stüdyosu, AI video stüdyosu, AI oyun stüdyosu, Super Agent, Odi, MCP',
    ogLocale: 'tr_TR',
  },
};

// Reuse the public README hero unchanged. Its immutable URL and attribution are
// recorded in repository-media.json and docs/readme/ASSETS.md.
export const socialImage = Object.freeze({
  url: 'https://releases.open-design.ai/open-motion/media/sha256/730e1d6235820d39ba8adde42810d1165377992136a3b20290ad5d504abb527b.jpg',
  width: 1586, height: 992, type: 'image/jpeg',
  alt: 'OpenDesign — Open. by design, the full-stack AI-native creative suite across Design, Motion, Game, and multimodal AI studios.',
});

export function pageMetadata(locale = 'zh-CN', cloudDiskless = false) {
  const entry = copy[locale] ?? copy.en;
  const description = cloudDiskless ? entry.cloudDescription : entry.ossDescription;
  const keywords = cloudDiskless ? entry.cloudKeywords : entry.ossKeywords;
  const tagline = cloudDiskless ? brand.website.cloudTagline : brand.website.tagline;
  const title = `${brand.website.name} — ${tagline}`;
  const shareTitle = `${brand.website.name} — ${brand.website.slogan} | Full-Stack AI-Native Creative Suite`;
  return {
    title,
    name: { description, keywords, 'application-name': brand.website.name, 'apple-mobile-web-app-title': brand.website.name,
      robots: 'noindex, nofollow', 'color-scheme': 'light dark',
      'twitter:card': 'summary_large_image', 'twitter:title': shareTitle, 'twitter:description': description,
      'twitter:image': socialImage.url, 'twitter:image:alt': socialImage.alt },
    property: { 'og:type': 'website', 'og:site_name': brand.website.name, 'og:title': shareTitle,
      'og:description': description, 'og:locale': entry.ogLocale, 'og:image': socialImage.url,
      'og:image:secure_url': socialImage.url, 'og:image:type': socialImage.type,
      'og:image:width': String(socialImage.width), 'og:image:height': String(socialImage.height), 'og:image:alt': socialImage.alt },
  };
}

const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
/** Replace the product copy in the built Studio head before it is served by Cloud. */
export function injectCloudPageMetadata(html, locale = 'zh-CN') {
  const meta = pageMetadata(locale, true);
  return html.replace(
    /<title>[^<]*<\/title>|(<meta (?:name|property)="(description|keywords|og:description|twitter:description)" content=")[^"]*(")/g,
    (_match, prefix, key, suffix) => {
      if (!prefix) return `<title>${escape(meta.title)}</title>`;
      const value = key === 'keywords' ? meta.name.keywords : meta.name.description;
      return `${prefix}${escape(value)}${suffix}`;
    },
  );
}

export const faviconLinks = () => [
  `<link rel="icon" type="image/png" sizes="32x32" href="${designSystemAsset('brand/favicon-32.png')}" />`,
  `<link rel="icon" type="image/svg+xml" sizes="any" href="${designSystemAsset(brand.favicon)}?v=2" />`,
  `<link rel="apple-touch-icon" sizes="180x180" href="${designSystemAsset('brand/apple-touch-icon.png')}" />`,
].join('\n');

/** Static HTML and the hydrated UI use the same copy, including no-JS startup/errors. */
export function renderPageMetadata(locale = 'zh-CN', surface = 'studio') {
  const meta = pageMetadata(locale);
  if (surface === 'design-system') {
    meta.title = `${brand.website.name} · Design System`;
    meta.name.description = `${brand.website.name} 共享设计系统：颜色、字体、组件、图标与品牌资源。`;
    meta.name.keywords = 'OpenDesign, Design System, tokens, components, icons, branding, Open. by design';
    meta.name['twitter:title'] = meta.property['og:title'] = meta.title;
    meta.name['twitter:description'] = meta.property['og:description'] = meta.name.description;
  }
  return [
    `<title>${escape(meta.title)}</title>`,
    ...['name', 'property'].flatMap(attribute => Object.entries(meta[attribute]).map(([key, value]) =>
      `<meta ${attribute}="${key}" content="${escape(value)}" />`)),
    faviconLinks(),
  ].join('\n');
}
