import {
  HTML_COMMUNITY_CANONICAL_BASE,
  HTML_COMMUNITY_CATEGORIES,
  type HtmlCommunityCategory,
} from './html-community.ts';
import copyJson from './localized-html-community-copy.json' with { type: 'json' };

const HTML_COMMUNITY_LOCALES = [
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

const LOCALE_PATH_PREFIX: Record<HtmlCommunityLocale, string> = {
  en: '',
  'zh-CN': '/zh',
  ja: '/ja',
  ko: '/ko',
  de: '/de',
  fr: '/fr',
  ru: '/ru',
  es: '/es',
  'pt-BR': '/pt-BR',
  it: '/it',
  tr: '/tr',
};

const LOCALE_ALIAS_MAP: Record<string, HtmlCommunityLocale> = {
  zh: 'zh-CN',
  'zh-cn': 'zh-CN',
  pt: 'pt-BR',
  'pt-br': 'pt-BR',
};

export type LocalizedHtmlCommunityRoute = {
  locale: HtmlCommunityLocale;
  slug: string | null;
  category: HtmlCommunityCategory | null;
  tag?: string | null;
  explicitLocalePrefix: boolean;
  /** True when visited via the legacy `/html` alias rather than canonical `/html-explore`. */
  isLegacyBase: boolean;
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

type RawLocaleEntry = {
  hubTitle: string;
  hubDescription: string;
  hubHeading: string;
  brandSuffix: string;
  byTemplate: string;
  detailDescTemplate: string;
  openSourceRepoLabel: string;
  tagsLabel: string;
  categoryPrefix: string;
};

const CATEGORY_LABELS = copyJson.categoryLabels as Record<HtmlCommunityLocale, Record<HtmlCommunityCategory, string>>;
const LOCALE_STRINGS = copyJson.locales as Record<HtmlCommunityLocale, RawLocaleEntry>;

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    // fail-open: preserve raw URL segment when percent-encoding is malformed
    return segment;
  }
}

function normalizeHtmlCommunityLocale(raw: string | null | undefined): HtmlCommunityLocale | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const aliased = LOCALE_ALIAS_MAP[trimmed];
  if (aliased) return aliased;
  return HTML_COMMUNITY_LOCALES.find((locale) => locale === trimmed) ?? null;
}

/**
 * Canonical path for OpenDesign Explore HTML Community pages:
 * - Default English (`en`): `/html-explore` and `/html-explore/:slug`
 * - Non-English locales: `/:locale/html-explore` and `/:locale/html-explore/:slug`
 */
export function localizedHtmlCommunityPath(locale: HtmlCommunityLocale, slug?: string | null): string {
  const cleanSlug = slug?.trim();
  const base = `${LOCALE_PATH_PREFIX[locale] ?? ''}${HTML_COMMUNITY_CANONICAL_BASE}`;
  return cleanSlug ? `${base}/${encodeURIComponent(cleanSlug)}` : base;
}

export function localizedHtmlTagPath(locale: HtmlCommunityLocale, tag: string): string {
  const cleanTag = tag.trim().toLowerCase().replace(/^#+/, '').replace(/\s+/g, '-');
  const base = `${LOCALE_PATH_PREFIX[locale] ?? ''}${HTML_COMMUNITY_CANONICAL_BASE}`;
  return `${base}/tag/${encodeURIComponent(cleanTag)}`;
}

export function parseLocalizedHtmlCommunityPath(pathname: string): LocalizedHtmlCommunityRoute | null {
  const normalized = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  const directTag = /^\/(html-explore|html)\/tag\/([^/]+)$/.exec(normalized);
  if (directTag) {
    const tag = decodeSegment(directTag[2]!).trim().toLowerCase();
    if (tag) {
      return {
        locale: 'en',
        slug: null,
        category: null,
        tag,
        explicitLocalePrefix: false,
        isLegacyBase: directTag[1] === 'html',
      };
    }
    return null;
  }
  const localizedTag = /^\/([^/]+)\/(html-explore|html)\/tag\/([^/]+)$/.exec(normalized);
  if (localizedTag) {
    const locale = normalizeHtmlCommunityLocale(localizedTag[1]);
    const tag = decodeSegment(localizedTag[3]!).trim().toLowerCase();
    if (locale && tag) {
      return {
        locale,
        slug: null,
        category: null,
        tag,
        explicitLocalePrefix: true,
        isLegacyBase: localizedTag[2] === 'html',
      };
    }
    return null;
  }
  const directCat = /^\/(html-explore|html)\/category\/([^/]+)$/.exec(normalized);
  if (directCat) {
    const cat = decodeSegment(directCat[2]!);
    if ((HTML_COMMUNITY_CATEGORIES as readonly string[]).includes(cat)) {
      return {
        locale: 'en',
        slug: null,
        category: cat as HtmlCommunityCategory,
        explicitLocalePrefix: false,
        isLegacyBase: directCat[1] === 'html',
      };
    }
    return null;
  }
  const localizedCat = /^\/([^/]+)\/(html-explore|html)\/category\/([^/]+)$/.exec(normalized);
  if (localizedCat) {
    const locale = normalizeHtmlCommunityLocale(localizedCat[1]);
    const cat = decodeSegment(localizedCat[3]!);
    if (locale && (HTML_COMMUNITY_CATEGORIES as readonly string[]).includes(cat)) {
      return {
        locale,
        slug: null,
        category: cat as HtmlCommunityCategory,
        explicitLocalePrefix: true,
        isLegacyBase: localizedCat[2] === 'html',
      };
    }
    return null;
  }
  const directMatch = /^\/(html-explore|html)(?:\/([^/]+))?$/.exec(normalized);
  if (directMatch) {
    return {
      locale: 'en',
      slug: directMatch[2] ? decodeSegment(directMatch[2]) : null,
      category: null,
      explicitLocalePrefix: false,
      isLegacyBase: directMatch[1] === 'html',
    };
  }
  const localizedMatch = /^\/([^/]+)\/(html-explore|html)(?:\/([^/]+))?$/.exec(normalized);
  if (!localizedMatch) return null;
  const locale = normalizeHtmlCommunityLocale(localizedMatch[1]);
  if (!locale) return null;
  return {
    locale,
    slug: localizedMatch[3] ? decodeSegment(localizedMatch[3]) : null,
    category: null,
    explicitLocalePrefix: true,
    isLegacyBase: localizedMatch[2] === 'html',
  };
}

export function getHtmlCommunityLocaleCopy(locale: HtmlCommunityLocale): HtmlCommunityLocaleCopy {
  const strings = LOCALE_STRINGS[locale] ?? LOCALE_STRINGS.en;
  const categories = CATEGORY_LABELS[locale] ?? CATEGORY_LABELS.en;
  return {
    hubTitle: strings.hubTitle,
    hubDescription: strings.hubDescription,
    hubHeading: strings.hubHeading,
    brandSuffix: strings.brandSuffix,
    byAuthor: (author: string) => strings.byTemplate.replace('{author}', author),
    categoryLabel: (category: HtmlCommunityCategory) => categories[category] ?? categories.other,
    defaultDetailDescription: (catLabel: string, author: string) =>
      strings.detailDescTemplate.replace('{category}', catLabel).replace('{author}', author),
    openSourceRepoLabel: strings.openSourceRepoLabel,
    tagsLabel: strings.tagsLabel,
    categoryPrefix: strings.categoryPrefix,
  };
}

export function localizeHtmlItemText(
  item: { title: string; description: string; i18n?: Record<string, { title?: string; description?: string } | undefined> },
  locale: string,
): { title: string; description: string } {
  if (!item.i18n) return { title: item.title, description: item.description };
  const trimmed = locale.trim();
  const lower = trimmed.toLowerCase();
  const candidates: string[] = [trimmed, lower];
  if (lower.startsWith('zh')) candidates.push('zh-CN', 'zh');
  else if (lower.startsWith('pt')) candidates.push('pt-BR', 'pt');
  else if (lower.includes('-')) candidates.push(lower.split('-')[0]!);
  for (const key of candidates) {
    const hit = item.i18n[key];
    if (hit && (hit.title || hit.description)) {
      return {
        title: hit.title || item.title,
        description: hit.description || item.description,
      };
    }
  }
  return { title: item.title, description: item.description };
}

export function getLocalizedHtmlDetailFaqs(
  locale: string,
  title: string,
): Array<{ q: string; a: string }> {
  const lower = locale.trim().toLowerCase();
  if (lower.startsWith('zh')) {
    return [
      {
        q: `如何在线预览并二创「${title}」HTML 作品？`,
        a: '点击详情页中的「Remix」按钮，即可将该 HTML 作品的交互结构带入 OpenDesign 工作区，直接修改代码、样式或逻辑并免费发布上线。',
      },
      {
        q: '如何免费托管并分享自己的 HTML 文件？',
        a: '在 OpenDesign Explore 上传单个 HTML 文件或 ZIP 压缩包，即可一键生成独立沙盒预览链接，支持打点评审与公开展示。',
      },
    ];
  }
  if (lower.startsWith('ja')) {
    return [
      {
        q: `「${title}」のHTML作品をオンラインでプレビュー・リミックスするには？`,
        a: '詳細ページの「Remix」をクリックすると OpenDesign ワークスペースで開き、HTML・CSS・JS を自由に編集してライブ公開できます。',
      },
      {
        q: '自分のHTMLファイルを無料でホスティング・共有できますか？',
        a: 'OpenDesign Explore に HTML ファイルまたは ZIP をアップロードするだけで、安全なサンドボックスURLを無料で発行できます。',
      },
    ];
  }
  if (lower.startsWith('ko')) {
    return [
      {
        q: `'${title}' HTML 작품을 온라인으로 미리보고 리믹스하는 방법은?`,
        a: '상세 페이지의 Remix 버튼을 클릭하면 OpenDesign 워크스페이스에서 바로 수정하고 무료로 라이브 URL을 배포할 수 있습니다.',
      },
      {
        q: '내 HTML 파일을 무료로 호스팅하고 공유할 수 있나요?',
        a: 'OpenDesign Explore에 HTML 파일이나 ZIP을 업로드하면 즉시 샌드박스 미리보기 링크가 생성됩니다.',
      },
    ];
  }
  if (lower.startsWith('de')) {
    return [
      {
        q: `Wie kann ich das HTML-Projekt „${title}“ live ansehen und remixen?`,
        a: 'Klicke auf Remix, um dieses interaktive HTML-Projekt in OpenDesign zu öffnen, anzupassen und als eigene Live-URL zu veröffentlichen.',
      },
      {
        q: 'Wie hoste ich eigene HTML-Dateien kostenlos online?',
        a: 'Lade eine HTML-Datei oder ein ZIP-Archiv auf OpenDesign Explore hoch und erhalte sofort eine sichere Sandbox-Vorschau-URL.',
      },
    ];
  }
  if (lower.startsWith('fr')) {
    return [
      {
        q: `Comment prévisualiser et remixer la création HTML « ${title} » ?`,
        a: 'Cliquez sur Remix pour ouvrir cette création HTML dans OpenDesign, personnaliser son design ou sa logique et publier votre lien.',
      },
      {
        q: 'Comment héberger gratuitement mon propre fichier HTML ?',
        a: 'Importez votre fichier HTML ou archive ZIP sur OpenDesign Explore pour obtenir une URL de prévisualisation sandbox gratuite.',
      },
    ];
  }
  if (lower.startsWith('ru')) {
    return [
      {
        q: `Как открыть и переделать HTML-проект «${title}»?`,
        a: 'Нажмите Remix, чтобы открыть этот интерактивный HTML-проект в OpenDesign, изменить его и опубликовать по собственной ссылке.',
      },
      {
        q: 'Как бесплатно разместить свой HTML-файл онлайн?',
        a: 'Загрузите HTML-файл или ZIP-архив в OpenDesign Explore и мгновенно получите изолированную ссылку для предпросмотра.',
      },
    ];
  }
  if (lower.startsWith('es')) {
    return [
      {
        q: `¿Cómo previsualizar y remezclar el proyecto HTML «${title}»?`,
        a: 'Haz clic en Remix para abrir esta creación HTML en OpenDesign, personalizar su diseño o código y publicar tu propio enlace.',
      },
      {
        q: '¿Cómo alojar gratis mi propio archivo HTML online?',
        a: 'Sube tu archivo HTML o ZIP en OpenDesign Explore para obtener al instante una URL de vista previa en sandbox gratis.',
      },
    ];
  }
  if (lower.startsWith('pt')) {
    return [
      {
        q: `Como visualizar e remixar o projeto HTML "${title}"?`,
        a: 'Clique em Remix para abrir esta criação HTML no OpenDesign, personalizar o layout ou código e publicar seu próprio link ao vivo.',
      },
      {
        q: 'Como hospedar meu próprio arquivo HTML gratuitamente?',
        a: 'Envie seu arquivo HTML ou ZIP no OpenDesign Explore para gerar instantaneamente uma URL de pré-visualização segura e gratuita.',
      },
    ];
  }
  if (lower.startsWith('it')) {
    return [
      {
        q: `Come visualizzare e remixare il progetto HTML "${title}"?`,
        a: 'Fai clic su Remix per aprire questa creazione HTML in OpenDesign, personalizzarla e pubblicare il tuo link live.',
      },
      {
        q: 'Come posso ospitare gratuitamente il mio file HTML online?',
        a: 'Carica un file HTML o uno ZIP su OpenDesign Explore per ottenere subito un link di anteprima sandbox gratuito.',
      },
    ];
  }
  if (lower.startsWith('tr')) {
    return [
      {
        q: `"${title}" HTML çalışmasını nasıl önizleyip remixleyebilirim?`,
        a: 'Bu etkileşimli HTML çalışmasını OpenDesign içinde açmak, düzenlemek ve kendi canlı bağlantınızı yayınlamak için Remix düğmesine tıklayın.',
      },
      {
        q: 'Kendi HTML dosyamı ücretsiz nasıl barındırabilirim?',
        a: 'HTML dosyanızı veya ZIP paketinizi OpenDesign Explore’a yükleyerek anında ücretsiz sandbox önizleme bağlantısı alın.',
      },
    ];
  }
  return [
    {
      q: `How can I preview and remix ${title} HTML demo?`,
      a: 'Click Remix on this page to open the interactive HTML creation in OpenDesign, customize its layout, code, or visuals with AI, and publish your own live URL.',
    },
    {
      q: 'How do I host and share my own HTML file for free?',
      a: 'Upload any single HTML file or ZIP bundle on OpenDesign Explore to get an instant sandboxed live preview link with anchored pin comments.',
    },
  ];
}
