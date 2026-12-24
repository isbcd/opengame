import type { HtmlCommunityItem } from '../shared/html-community.ts';
import {
  getHtmlCommunityLocaleCopy,
  HTML_COMMUNITY_LOCALES,
  localizedHtmlCommunityPath,
  localizedHtmlCommunitySeoLinks,
  parseLocalizedHtmlCommunityPath,
  type HtmlCommunityLocale,
} from '../shared/localized-html-community.ts';

const DEFAULT_OG_IMAGE =
  'https://releases.open-design.ai/open-motion/media/sha256/730e1d6235820d39ba8adde42810d1165377992136a3b20290ad5d504abb527b.jpg';

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function resolveAbsoluteUrl(raw: string | null | undefined, origin: string): string {
  if (!raw) return DEFAULT_OG_IMAGE;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith('/')) return `${origin}${raw}`;
  return DEFAULT_OG_IMAGE;
}

function serializeJsonLd(data: Record<string, unknown>): string {
  // Escape </script> sequences so user-controlled fields cannot break out of JSON-LD script tags.
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

function localizedItemText(item: HtmlCommunityItem, locale: HtmlCommunityLocale): { title: string; description: string } {
  const translated = item.i18n?.[locale];
  return {
    title: translated?.title?.trim() || item.title,
    description: translated?.description?.trim() || item.description,
  };
}

export function isHtmlCommunitySeoPath(pathname: string): boolean {
  return parseLocalizedHtmlCommunityPath(pathname) !== null;
}

export function extractHtmlCommunityItemParam(pathname: string): string | null {
  return parseLocalizedHtmlCommunityPath(pathname)?.slug ?? null;
}

export function injectHtmlCommunitySeo(
  html: string,
  pathname: string,
  origin: string,
  item?: HtmlCommunityItem | null,
): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const parsed = parseLocalizedHtmlCommunityPath(pathname) ?? {
    locale: 'en' as HtmlCommunityLocale,
    slug: null,
    explicitLocalePrefix: false,
  };
  const locale = parsed.locale;
  const copy = getHtmlCommunityLocaleCopy(locale);

  const isDetail = Boolean(item);
  const localizedItem = item ? localizedItemText(item, locale) : null;
  const itemCategoryLabel = item ? copy.categoryLabel(item.category) : '';
  const title = isDetail
    ? `${localizedItem!.title} — ${copy.brandSuffix}`
    : copy.hubTitle;
  const description = isDetail
    ? (localizedItem!.description?.trim() || copy.defaultDetailDescription(itemCategoryLabel, item!.authorName))
    : copy.hubDescription;

  const canonicalSlug = isDetail ? item!.id : null;
  const seoLinks = localizedHtmlCommunitySeoLinks(pathname, cleanOrigin, canonicalSlug);
  const canonicalUrl =
    seoLinks.find((link) => link.rel === 'canonical')?.href
    ?? `${cleanOrigin}${localizedHtmlCommunityPath(locale, canonicalSlug)}`;
  const ogImage = resolveAbsoluteUrl(item?.coverUrl, cleanOrigin);
  const ogType = isDetail ? 'article' : 'website';

  const jsonLd: Record<string, unknown> = isDetail
    ? {
        '@context': 'https://schema.org',
        '@type': 'WebApplication',
        inLanguage: locale,
        name: localizedItem!.title,
        description,
        url: canonicalUrl,
        applicationCategory: itemCategoryLabel,
        operatingSystem: 'Web Browser',
        image: ogImage,
        author: {
          '@type': 'Person',
          name: item!.authorName,
        },
        keywords: item!.tags.join(', '),
        datePublished: new Date(item!.publishedAt || item!.createdAt).toISOString(),
        dateModified: new Date(item!.updatedAt || item!.publishedAt || item!.createdAt).toISOString(),
        ...(item!.sourceRepoUrl ? { codeRepository: item!.sourceRepoUrl } : {}),
        ...(item!.sourceLicense ? { license: item!.sourceLicense } : {}),
        offers: {
          '@type': 'Offer',
          price: '0',
          priceCurrency: 'USD',
        },
      }
    : {
        '@context': 'https://schema.org',
        '@type': 'CollectionPage',
        inLanguage: locale,
        name: copy.hubTitle,
        description: copy.hubDescription,
        url: canonicalUrl,
        isPartOf: {
          '@type': 'WebSite',
          name: 'OpenDesign',
          url: cleanOrigin,
        },
      };

  const linkTags = seoLinks.map(({ rel, href, hreflang }) =>
    hreflang
      ? `<link rel="${rel}" hreflang="${escapeHtml(hreflang)}" href="${escapeHtml(href)}" />`
      : `<link rel="${rel}" href="${escapeHtml(href)}" />`,
  );

  const metadataBlock = [
    '<!-- openmotion:metadata -->',
    `<title>${escapeHtml(title)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}" />`,
    '<meta name="application-name" content="OpenDesign" />',
    '<meta name="apple-mobile-web-app-title" content="OpenDesign" />',
    '<meta name="robots" content="index, follow" />',
    ...linkTags,
    '<meta name="color-scheme" content="light dark" />',
    '<meta name="twitter:card" content="summary_large_image" />',
    `<meta name="twitter:title" content="${escapeHtml(title)}" />`,
    `<meta name="twitter:description" content="${escapeHtml(description)}" />`,
    `<meta name="twitter:image" content="${escapeHtml(ogImage)}" />`,
    `<meta property="og:type" content="${ogType}" />`,
    `<meta property="og:locale" content="${escapeHtml(locale.replace('-', '_'))}" />`,
    '<meta property="og:site_name" content="OpenDesign" />',
    `<meta property="og:title" content="${escapeHtml(title)}" />`,
    `<meta property="og:description" content="${escapeHtml(description)}" />`,
    `<meta property="og:url" content="${escapeHtml(canonicalUrl)}" />`,
    `<meta property="og:image" content="${escapeHtml(ogImage)}" />`,
    '<link rel="icon" type="image/png" sizes="32x32" href="/design-system/brand/favicon-32.png" />',
    '<link rel="icon" type="image/svg+xml" sizes="any" href="/design-system/brand/favicon.svg?v=2" />',
    '<link rel="apple-touch-icon" sizes="180x180" href="/design-system/brand/apple-touch-icon.png" />',
    '<meta name="theme-color" content="#0c0d0e" data-light="#f4f4f4" data-dark="#0c0d0e" />',
    `<script type="application/ld+json">${serializeJsonLd(jsonLd)}</script>`,
    '<!-- /openmotion:metadata -->',
  ].join('\n');

  let next = html.replace(
    /<!-- openmotion:metadata -->[\s\S]*?<!-- \/openmotion:metadata -->/,
    metadataBlock,
  );

  next = next.replace(/<html\s+lang="[^"]*"/i, `<html lang="${escapeHtml(locale)}"`);

  // Inject crawlable semantic summary inside #root (replaced automatically when React mounts).
  const ssrSummary = isDetail
    ? [
        '<main data-seo-ssr="true" style="max-width:760px;margin:48px auto;padding:0 24px;font-family:system-ui,sans-serif;color:#e5e7eb;">',
        `<h1>${escapeHtml(localizedItem!.title)}</h1>`,
        `<p>${escapeHtml(description)}</p>`,
        `<p>${escapeHtml(copy.byAuthor(item!.authorName))} · ${escapeHtml(copy.categoryPrefix)}: ${escapeHtml(itemCategoryLabel)}${item!.tags.length ? ` · ${escapeHtml(copy.tagsLabel)}: ${escapeHtml(item!.tags.join(', '))}` : ''}</p>`,
        item!.sourceRepoUrl
          ? `<p>${escapeHtml(copy.openSourceRepoLabel)}: <a href="${escapeHtml(item!.sourceRepoUrl)}" rel="noopener noreferrer">${escapeHtml(item!.sourceRepoUrl)}</a>${item!.sourceLicense ? ` (${escapeHtml(item!.sourceLicense)})` : ''}</p>`
          : '',
        '</main>',
      ].join('')
    : [
        '<main data-seo-ssr="true" style="max-width:760px;margin:48px auto;padding:0 24px;font-family:system-ui,sans-serif;color:#e5e7eb;">',
        `<h1>${escapeHtml(copy.hubHeading)}</h1>`,
        `<p>${escapeHtml(copy.hubDescription)}</p>`,
        '</main>',
      ].join('');

  next = next.replace(
    /<div id="root">[\s\S]*?<\/div>\s*<script/,
    `<div id="root">${ssrSummary}</div>\n    <script`,
  );

  return next;
}

export function renderHtmlCommunityRobotsTxt(origin: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const allowLines = [
    'Allow: /html',
    'Allow: /html/',
    ...HTML_COMMUNITY_LOCALES.filter((l) => l !== 'en').flatMap((locale) => [
      `Allow: /${locale}/html`,
      `Allow: /${locale}/html/`,
    ]),
  ];
  return [
    'User-agent: *',
    ...allowLines,
    'Disallow: /api/',
    'Disallow: /motion-api/',
    'Disallow: /design-api/',
    'Disallow: /settings',
    'Disallow: /mcp',
    '',
    `Sitemap: ${cleanOrigin}/sitemap.xml`,
    '',
  ].join('\n');
}

function renderAlternatesXml(cleanOrigin: string, slug?: string | null): string {
  const lines = HTML_COMMUNITY_LOCALES.map((locale) => {
    const href = `${cleanOrigin}${localizedHtmlCommunityPath(locale, slug)}`;
    return `    <xhtml:link rel="alternate" hreflang="${escapeXml(locale)}" href="${escapeXml(href)}" />`;
  });
  const defaultHref = `${cleanOrigin}${localizedHtmlCommunityPath('en', slug)}`;
  lines.push(`    <xhtml:link rel="alternate" hreflang="x-default" href="${escapeXml(defaultHref)}" />`);
  return lines.join('\n');
}

export function renderHtmlCommunitySitemapXml(origin: string, items: readonly HtmlCommunityItem[]): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const nowIso = new Date().toISOString();
  const urls: string[] = [];

  const hubAlternates = renderAlternatesXml(cleanOrigin, null);
  for (const locale of HTML_COMMUNITY_LOCALES) {
    const loc = `${cleanOrigin}${localizedHtmlCommunityPath(locale, null)}`;
    urls.push(
      `  <url>\n    <loc>${escapeXml(loc)}</loc>\n    <lastmod>${nowIso}</lastmod>\n    <changefreq>daily</changefreq>\n    <priority>${locale === 'en' ? '1.0' : '0.9'}</priority>\n${hubAlternates}\n  </url>`,
    );
  }

  const seen = new Set<string>();
  for (const item of items) {
    if (!item?.id || seen.has(item.id)) continue;
    if (item.visibility === 'private') continue;
    seen.add(item.id);
    const lastmod = new Date(item.updatedAt || item.publishedAt || item.createdAt || Date.now()).toISOString();
    const itemAlternates = renderAlternatesXml(cleanOrigin, item.id);
    const priority = item.moderationStatus === 'featured' ? '0.8' : '0.6';
    for (const locale of HTML_COMMUNITY_LOCALES) {
      const loc = `${cleanOrigin}${localizedHtmlCommunityPath(locale, item.id)}`;
      urls.push(
        `  <url>\n    <loc>${escapeXml(loc)}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>${priority}</priority>\n${itemAlternates}\n  </url>`,
      );
    }
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">',
    ...urls,
    '</urlset>',
    '',
  ].join('\n');
}
