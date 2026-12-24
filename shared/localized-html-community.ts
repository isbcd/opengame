import { HTML_COMMUNITY_CATEGORIES, type HtmlCommunityCategory } from './html-community.ts';

// Mirrors MODEL_HUB_LOCALES in shared/localized-model-hub.ts (11 supported Studio locales).
export const HTML_COMMUNITY_LOCALES = [
  'en',
  'zh-CN',
  'ja',
  'ko',
  'de',
  'fr',
  'ru',
  'es',
  'pt-BR',
  'it',
  'tr',
] as const;

export type HtmlCommunityLocale = typeof HTML_COMMUNITY_LOCALES[number];

export type LocalizedHtmlCommunityRoute = {
  locale: HtmlCommunityLocale;
  slug: string | null;
  category: HtmlCommunityCategory | null;
  explicitLocalePrefix: boolean;
};

export type HtmlCommunitySeoLink = {
  rel: 'canonical' | 'alternate';
  href: string;
  hreflang?: string;
};

export type HtmlCommunityLocaleCopy = {
  hubTitle: string;
  hubDescription: string;
  hubHeading: string;
  brandSuffix: string;
  byAuthor: (author: string) => string;
  categoryLabel: (category: HtmlCommunityCategory) => string;
  defaultDetailDescription: (categoryLabel: string, author: string) => string;
  openSourceRepoLabel: string;
  tagsLabel: string;
  categoryPrefix: string;
};

const CATEGORY_LABELS: Record<HtmlCommunityLocale, Record<HtmlCommunityCategory, string>> = {
  en: {
    games: 'Games & Playables',
    'web-apps': 'Web & Mobile Apps',
    'decks-reports': 'Decks & Reports',
    'tools-dashboards': 'Tools & Dashboards',
    'motion-3d': 'Motion & 3D',
    other: 'Other HTML',
  },
  'zh-CN': {
    games: '游戏与互动体验',
    'web-apps': '网页与移动应用',
    'decks-reports': '演示文稿与报告',
    'tools-dashboards': '工具与数据看板',
    'motion-3d': '动效与 3D',
    other: '其他 HTML 作品',
  },
  ja: {
    games: 'ゲーム＆プレイアブル',
    'web-apps': 'Web・モバイルアプリ',
    'decks-reports': 'スライド＆レポート',
    'tools-dashboards': 'ツール＆ダッシュボード',
    'motion-3d': 'モーション＆3D',
    other: 'その他の HTML',
  },
  ko: {
    games: '게임 & 플레이어블',
    'web-apps': '웹 & 모바일 앱',
    'decks-reports': '프레젠테이션 & 리포트',
    'tools-dashboards': '도구 & 대시보드',
    'motion-3d': '모션 & 3D',
    other: '기타 HTML',
  },
  de: {
    games: 'Spiele & Playables',
    'web-apps': 'Web- & Mobile-Apps',
    'decks-reports': 'Präsentationen & Berichte',
    'tools-dashboards': 'Tools & Dashboards',
    'motion-3d': 'Motion & 3D',
    other: 'Weitere HTML-Projekte',
  },
  fr: {
    games: 'Jeux & Expériences',
    'web-apps': 'Applications Web & Mobiles',
    'decks-reports': 'Présentations & Rapports',
    'tools-dashboards': 'Outils & Tableaux de bord',
    'motion-3d': 'Motion & 3D',
    other: 'Autres créations HTML',
  },
  ru: {
    games: 'Игры и интерактивы',
    'web-apps': 'Веб и мобильные приложения',
    'decks-reports': 'Презентации и отчёты',
    'tools-dashboards': 'Инструменты и дашборды',
    'motion-3d': 'Моушн и 3D',
    other: 'Другие HTML-проекты',
  },
  es: {
    games: 'Juegos e Interactivos',
    'web-apps': 'Apps Web y Móviles',
    'decks-reports': 'Presentaciones e Informes',
    'tools-dashboards': 'Herramientas y Paneles',
    'motion-3d': 'Motion y 3D',
    other: 'Otros proyectos HTML',
  },
  'pt-BR': {
    games: 'Jogos e Interativos',
    'web-apps': 'Apps Web e Mobile',
    'decks-reports': 'Apresentações e Relatórios',
    'tools-dashboards': 'Ferramentas e Dashboards',
    'motion-3d': 'Motion e 3D',
    other: 'Outros projetos HTML',
  },
  it: {
    games: 'Giochi e Esperienze',
    'web-apps': 'App Web e Mobile',
    'decks-reports': 'Presentazioni e Report',
    'tools-dashboards': 'Strumenti e Dashboard',
    'motion-3d': 'Motion e 3D',
    other: 'Altri progetti HTML',
  },
  tr: {
    games: 'Oyunlar ve Etkileşimli İşler',
    'web-apps': 'Web ve Mobil Uygulamalar',
    'decks-reports': 'Sunumlar ve Raporlar',
    'tools-dashboards': 'Araçlar ve Panolar',
    'motion-3d': 'Hareket ve 3D',
    other: 'Diğer HTML Çalışmaları',
  },
};

const LOCALE_STRINGS: Record<HtmlCommunityLocale, Omit<HtmlCommunityLocaleCopy, 'byAuthor' | 'categoryLabel' | 'defaultDetailDescription'> & {
  byPrefix: string;
  detailDescTpl: (cat: string, author: string) => string;
}> = {
  en: {
    hubTitle: 'OpenDesign HTML Community — Free HTML Hosting, Live Preview & Interactive Creations',
    hubDescription:
      'Explore open-source HTML creations, interactive games, web prototypes, slide decks, and dashboards. Upload any HTML file, folder, or ZIP for free one-click cloud hosting, live preview, team review comments, and AI remixing.',
    hubHeading: 'Free HTML Hosting & Interactive Creation Community',
    brandSuffix: 'OpenDesign HTML Community',
    byPrefix: 'By',
    detailDescTpl: (cat, author) =>
      `Interactive ${cat} created by ${author}. Preview live, leave review pins, or remix with OpenDesign.`,
    openSourceRepoLabel: 'Open-source repository',
    tagsLabel: 'Tags',
    categoryPrefix: 'Category',
  },
  'zh-CN': {
    hubTitle: 'OpenDesign HTML 社区 — 免费 HTML 托管、在线预览与互动作品集',
    hubDescription:
      '探索开源 HTML 互动作品、小游戏、网页原型、演示文稿与数据看板。上传 HTML 文件、文件夹或 ZIP，免费一键云端托管、实时预览、打点评审与 AI 二次创作。',
    hubHeading: '免费 HTML 托管与互动作品社区',
    brandSuffix: 'OpenDesign HTML 社区',
    byPrefix: '作者',
    detailDescTpl: (cat, author) =>
      `由 ${author} 创作的互动${cat}。支持实时预览、画面打点评论与 OpenDesign 一键二创。`,
    openSourceRepoLabel: '开源仓库',
    tagsLabel: '标签',
    categoryPrefix: '分类',
  },
  ja: {
    hubTitle: 'OpenDesign HTML コミュニティ — 無料 HTML ホスティング・ライブプレビュー＆インタラクティブ作品',
    hubDescription:
      'オープンソースの HTML 作品、ブラウザゲーム、Web プロトタイプ、スライド、ダッシュボードを探索。HTML ファイルや ZIP を無料でワンクリック公開し、ライブプレビューやコメントレビュー、AI リミックスができます。',
    hubHeading: '無料 HTML ホスティング＆インタラクティブ作品コミュニティ',
    brandSuffix: 'OpenDesign HTML コミュニティ',
    byPrefix: '作成者',
    detailDescTpl: (cat, author) =>
      `${author} によるインタラクティブな${cat}。ライブプレビュー、ピン留めレビュー、OpenDesign でのリミックスに対応。`,
    openSourceRepoLabel: 'オープンソースリポジトリ',
    tagsLabel: 'タグ',
    categoryPrefix: 'カテゴリ',
  },
  ko: {
    hubTitle: 'OpenDesign HTML 커뮤니티 — 무료 HTML 호스팅, 라이브 미리보기 및 인터랙티브 작품',
    hubDescription:
      '오픈소스 HTML 작품, 인터랙티브 게임, 웹 프로토타입, 슬라이드 덱, 대시보드를 탐색하세요. HTML 파일이나 ZIP을 무료로 원클릭 배포하고 실시간 미리보기, 핀 리뷰, AI 리믹스를 이용할 수 있습니다.',
    hubHeading: '무료 HTML 호스팅 & 인터랙티브 작품 커뮤니티',
    brandSuffix: 'OpenDesign HTML 커뮤니티',
    byPrefix: '제작자',
    detailDescTpl: (cat, author) =>
      `${author}님이 만든 인터랙티브 ${cat}. 라이브 미리보기, 리뷰 핀, OpenDesign 리믹스를 지원합니다.`,
    openSourceRepoLabel: '오픈소스 저장소',
    tagsLabel: '태그',
    categoryPrefix: '카테고리',
  },
  de: {
    hubTitle: 'OpenDesign HTML-Community — Kostenloses HTML-Hosting, Live-Vorschau & interaktive Projekte',
    hubDescription:
      'Entdecke Open-Source-HTML-Projekte, interaktive Spiele, Web-Prototypen, Präsentationen und Dashboards. Lade HTML-Dateien oder ZIP-Archive kostenlos mit einem Klick hoch für Live-Vorschau, Pin-Reviews und KI-Remix.',
    hubHeading: 'Kostenloses HTML-Hosting & Community für interaktive Web-Kreationen',
    brandSuffix: 'OpenDesign HTML-Community',
    byPrefix: 'Von',
    detailDescTpl: (cat, author) =>
      `Interaktives Projekt (${cat}) von ${author}. Live ansehen, Review-Pins setzen oder mit OpenDesign remixen.`,
    openSourceRepoLabel: 'Open-Source-Repository',
    tagsLabel: 'Tags',
    categoryPrefix: 'Kategorie',
  },
  fr: {
    hubTitle: 'Communauté HTML OpenDesign — Hébergement HTML gratuit, aperçu en direct & créations interactives',
    hubDescription:
      'Explorez des créations HTML open source, jeux interactifs, prototypes web, présentations et tableaux de bord. Importez un fichier HTML ou ZIP pour un hébergement cloud gratuit en un clic, des avis épinglés et le remix IA.',
    hubHeading: 'Hébergement HTML gratuit et communauté de créations interactives',
    brandSuffix: 'Communauté HTML OpenDesign',
    byPrefix: 'Par',
    detailDescTpl: (cat, author) =>
      `Création interactive (${cat}) par ${author}. Prévisualisez en direct, commentez par épingle ou remixez avec OpenDesign.`,
    openSourceRepoLabel: 'Dépôt open source',
    tagsLabel: 'Tags',
    categoryPrefix: 'Catégorie',
  },
  ru: {
    hubTitle: 'HTML-сообщество OpenDesign — Бесплатный хостинг HTML, живой просмотр и интерактивные проекты',
    hubDescription:
      'Изучайте open-source HTML-работы, браузерные игры, веб-прототипы, презентации и дашборды. Загрузите HTML или ZIP в один клик для бесплатного облачного хостинга, комментариев по точкам и ремикса с ИИ.',
    hubHeading: 'Бесплатный HTML-хостинг и сообщество интерактивных работ',
    brandSuffix: 'HTML-сообщество OpenDesign',
    byPrefix: 'Автор',
    detailDescTpl: (cat, author) =>
      `Интерактивный проект (${cat}) от ${author}. Живой предпросмотр, точечные комментарии и ремикс в OpenDesign.`,
    openSourceRepoLabel: 'Репозиторий с открытым исходным кодом',
    tagsLabel: 'Теги',
    categoryPrefix: 'Категория',
  },
  es: {
    hubTitle: 'Comunidad HTML de OpenDesign — Hosting HTML gratuito, vista previa en vivo y creaciones interactivas',
    hubDescription:
      'Explora creaciones HTML de código abierto, juegos interactivos, prototipos web, presentaciones y paneles. Sube cualquier archivo HTML o ZIP para alojarlo gratis en un clic con vista previa, comentarios con pines y remix con IA.',
    hubHeading: 'Hosting HTML gratuito y comunidad de creaciones interactivas',
    brandSuffix: 'Comunidad HTML de OpenDesign',
    byPrefix: 'Por',
    detailDescTpl: (cat, author) =>
      `Proyecto interactivo (${cat}) creado por ${author}. Previsualiza en vivo, deja pines de revisión o haz remix en OpenDesign.`,
    openSourceRepoLabel: 'Repositorio de código abierto',
    tagsLabel: 'Etiquetas',
    categoryPrefix: 'Categoría',
  },
  'pt-BR': {
    hubTitle: 'Comunidade HTML OpenDesign — Hospedagem HTML gratuita, prévia ao vivo e criações interativas',
    hubDescription:
      'Explore criações HTML open source, jogos interativos, protótipos web, apresentações e dashboards. Envie um arquivo HTML ou ZIP para hospedagem gratuita em um clique, revisão com pins e remix com IA.',
    hubHeading: 'Hospedagem HTML gratuita e comunidade de criações interativas',
    brandSuffix: 'Comunidade HTML OpenDesign',
    byPrefix: 'Por',
    detailDescTpl: (cat, author) =>
      `Projeto interativo (${cat}) criado por ${author}. Visualize ao vivo, deixe pins de revisão ou faça remix no OpenDesign.`,
    openSourceRepoLabel: 'Repositório open source',
    tagsLabel: 'Tags',
    categoryPrefix: 'Categoria',
  },
  it: {
    hubTitle: 'Community HTML OpenDesign — Hosting HTML gratuito, anteprima live e creazioni interattive',
    hubDescription:
      'Esplora creazioni HTML open source, giochi interattivi, prototipi web, presentazioni e dashboard. Carica file HTML o ZIP per hosting cloud gratuito in un clic, commenti con pin e remix con IA.',
    hubHeading: 'Hosting HTML gratuito e community di creazioni interattive',
    brandSuffix: 'Community HTML OpenDesign',
    byPrefix: 'Di',
    detailDescTpl: (cat, author) =>
      `Creazione interattiva (${cat}) di ${author}. Guarda l’anteprima live, lascia pin di revisione o fai remix su OpenDesign.`,
    openSourceRepoLabel: 'Repository open source',
    tagsLabel: 'Tag',
    categoryPrefix: 'Categoria',
  },
  tr: {
    hubTitle: 'OpenDesign HTML Topluluğu — Ücretsiz HTML Barındırma, Canlı Önizleme ve Etkileşimli Çalışmalar',
    hubDescription:
      'Açık kaynak HTML çalışmalarını, etkileşimli oyunları, web prototiplerini, sunumları ve panoları keşfedin. HTML dosyası veya ZIP yükleyerek tek tıkla ücretsiz bulut barındırma, pinli yorum ve yapay zeka remixi kullanın.',
    hubHeading: 'Ücretsiz HTML Barındırma ve Etkileşimli Çalışma Topluluğu',
    brandSuffix: 'OpenDesign HTML Topluluğu',
    byPrefix: 'Geliştiren',
    detailDescTpl: (cat, author) =>
      `${author} tarafından oluşturulan etkileşimli ${cat}. Canlı önizleyin, inceleme pini bırakın veya OpenDesign ile remixleyin.`,
    openSourceRepoLabel: 'Açık kaynak deposu',
    tagsLabel: 'Etiketler',
    categoryPrefix: 'Kategori',
  },
};

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function normalizeHtmlCommunityLocale(raw: string | null | undefined): HtmlCommunityLocale | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed === 'zh' || trimmed === 'zh-cn') return 'zh-CN';
  if (trimmed === 'pt' || trimmed === 'pt-br') return 'pt-BR';
  return HTML_COMMUNITY_LOCALES.find((locale) => locale === trimmed) ?? null;
}

/**
 * Public URL path segment for each locale (`zh-CN` uses concise `/zh`, `en` uses root `/html-explore`).
 */
export function htmlCommunityLocaleSegment(locale: HtmlCommunityLocale): string {
  return locale === 'zh-CN' ? 'zh' : locale;
}

/**
 * Canonical path for HTML Community pages:
 * - Default English (`en`): `/html-explore` and `/html-explore/:slug`
 * - Chinese (`zh-CN`): `/zh/html-explore` and `/zh/html-explore/:slug`
 * - Other locales: `/:locale/html-explore` and `/:locale/html-explore/:slug`
 */
export function localizedHtmlCommunityPath(locale: HtmlCommunityLocale, slug?: string | null): string {
  const cleanSlug = slug?.trim();
  const base = locale === 'en' ? '/html-explore' : `/${htmlCommunityLocaleSegment(locale)}/html-explore`;
  return cleanSlug ? `${base}/${encodeURIComponent(cleanSlug)}` : base;
}

export function localizedHtmlCategoryPath(locale: HtmlCommunityLocale, category: HtmlCommunityCategory): string {
  const base = locale === 'en' ? '/html-explore' : `/${htmlCommunityLocaleSegment(locale)}/html-explore`;
  return `${base}/category/${encodeURIComponent(category)}`;
}

export function parseLocalizedHtmlCommunityPath(pathname: string): LocalizedHtmlCommunityRoute | null {
  const normalized = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  if (normalized === '/html-explore') {
    return { locale: 'en', slug: null, category: null, explicitLocalePrefix: false };
  }
  const directCatMatch = /^\/html-explore\/category\/([^/]+)$/.exec(normalized);
  if (directCatMatch) {
    const cat = decodeSegment(directCatMatch[1]);
    if ((HTML_COMMUNITY_CATEGORIES as readonly string[]).includes(cat)) {
      return { locale: 'en', slug: null, category: cat as HtmlCommunityCategory, explicitLocalePrefix: false };
    }
    return null;
  }
  const directMatch = /^\/html-explore\/([^/]+)$/.exec(normalized);
  if (directMatch) {
    return { locale: 'en', slug: decodeSegment(directMatch[1]), category: null, explicitLocalePrefix: false };
  }
  const localizedCatMatch = /^\/([^/]+)\/html-explore\/category\/([^/]+)$/.exec(normalized);
  if (localizedCatMatch) {
    const locale = normalizeHtmlCommunityLocale(localizedCatMatch[1]);
    const cat = decodeSegment(localizedCatMatch[2]);
    if (locale && (HTML_COMMUNITY_CATEGORIES as readonly string[]).includes(cat)) {
      return { locale, slug: null, category: cat as HtmlCommunityCategory, explicitLocalePrefix: true };
    }
    return null;
  }
  const localizedMatch = /^\/([^/]+)\/html-explore(?:\/([^/]+))?$/.exec(normalized);
  if (!localizedMatch) return null;
  const locale = normalizeHtmlCommunityLocale(localizedMatch[1]);
  if (!locale) return null;
  return {
    locale,
    slug: localizedMatch[2] ? decodeSegment(localizedMatch[2]) : null,
    category: null,
    explicitLocalePrefix: true,
  };
}

export function localizedHtmlCommunitySeoLinks(
  pathname: string,
  origin: string,
  canonicalSlug?: string | null,
  availableLocales: readonly HtmlCommunityLocale[] = HTML_COMMUNITY_LOCALES,
): HtmlCommunitySeoLink[] {
  const route = parseLocalizedHtmlCommunityPath(pathname);
  if (!route) return [];
  const cleanOrigin = origin.replace(/\/+$/, '');
  const locales = availableLocales.length > 0 ? availableLocales : (['en'] as const);
  const hrefFor = (locale: HtmlCommunityLocale) => {
    if (route.category) return `${cleanOrigin}${localizedHtmlCategoryPath(locale, route.category)}`;
    const effectiveSlug = canonicalSlug !== undefined ? canonicalSlug : route.slug;
    return `${cleanOrigin}${localizedHtmlCommunityPath(locale, effectiveSlug)}`;
  };
  const canonicalLocale: HtmlCommunityLocale = locales.includes(route.locale) ? route.locale : 'en';
  return [
    { rel: 'canonical', href: hrefFor(canonicalLocale) },
    ...locales.map((locale) => ({
      rel: 'alternate' as const,
      hreflang: locale,
      href: hrefFor(locale),
    })),
    { rel: 'alternate', hreflang: 'x-default', href: hrefFor('en') },
  ];
}

export function getHtmlCommunityLocaleCopy(locale: HtmlCommunityLocale): HtmlCommunityLocaleCopy {
  const strings = LOCALE_STRINGS[locale] ?? LOCALE_STRINGS.en;
  const categories = CATEGORY_LABELS[locale] ?? CATEGORY_LABELS.en;
  return {
    hubTitle: strings.hubTitle,
    hubDescription: strings.hubDescription,
    hubHeading: strings.hubHeading,
    brandSuffix: strings.brandSuffix,
    byAuthor: (author: string) => `${strings.byPrefix} ${author}`,
    categoryLabel: (category: HtmlCommunityCategory) => categories[category] ?? categories.other,
    defaultDetailDescription: (catLabel: string, author: string) => strings.detailDescTpl(catLabel, author),
    openSourceRepoLabel: strings.openSourceRepoLabel,
    tagsLabel: strings.tagsLabel,
    categoryPrefix: strings.categoryPrefix,
  };
}
