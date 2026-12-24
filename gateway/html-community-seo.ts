import { HTML_COMMUNITY_CATEGORY_META, type HtmlCommunityItem } from '../shared/html-community.ts';

const DEFAULT_OG_IMAGE =
  'https://releases.open-design.ai/open-motion/media/sha256/730e1d6235820d39ba8adde42810d1165377992136a3b20290ad5d504abb527b.jpg';

const HUB_TITLE = 'OpenDesign HTML Community — Free HTML Hosting, Live Preview & Interactive Creations';
const HUB_DESCRIPTION =
  'Explore open-source HTML creations, interactive games, web prototypes, slide decks, and dashboards. Upload any HTML file, folder, or ZIP for free one-click cloud hosting, live preview, team review comments, and AI remixing.';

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

function categoryLabel(category: HtmlCommunityItem['category']): string {
  return HTML_COMMUNITY_CATEGORY_META.find(c => c.id === category)?.label ?? 'HTML Creation';
}

function serializeJsonLd(data: Record<string, unknown>): string {
  // Escape </script> sequences so user-controlled fields cannot break out of JSON-LD script tags.
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

export function isHtmlCommunitySeoPath(pathname: string): boolean {
  const normalized = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  return normalized === '/html-explore' || normalized.startsWith('/html-explore/');
}

export function extractHtmlCommunityItemParam(pathname: string): string | null {
  const normalized = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  const match = /^\/html-explore\/([^/]+)$/.exec(normalized);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function injectHtmlCommunitySeo(
  html: string,
  pathname: string,
  origin: string,
  item?: HtmlCommunityItem | null,
): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const normalizedPath = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;

  const isDetail = Boolean(item);
  const title = isDetail
    ? `${item!.title} — OpenDesign HTML Community`
    : HUB_TITLE;
  const description = isDetail
    ? (item!.description?.trim()
      || `Interactive ${categoryLabel(item!.category)} created by ${item!.authorName}. Preview live, leave review pins, or remix with OpenDesign.`)
    : HUB_DESCRIPTION;
  const canonicalPath = isDetail
    ? `/html-explore/${encodeURIComponent(item!.id)}`
    : (normalizedPath === '/html-explore' ? '/html-explore' : normalizedPath);
  const canonicalUrl = `${cleanOrigin}${canonicalPath}`;
  const ogImage = resolveAbsoluteUrl(item?.coverUrl, cleanOrigin);
  const ogType = isDetail ? 'article' : 'website';

  const jsonLd: Record<string, unknown> = isDetail
    ? {
        '@context': 'https://schema.org',
        '@type': 'WebApplication',
        name: item!.title,
        description,
        url: canonicalUrl,
        applicationCategory: categoryLabel(item!.category),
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
        name: HUB_TITLE,
        description: HUB_DESCRIPTION,
        url: canonicalUrl,
        isPartOf: {
          '@type': 'WebSite',
          name: 'OpenDesign',
          url: cleanOrigin,
        },
      };

  const metadataBlock = [
    '<!-- openmotion:metadata -->',
    `<title>${escapeHtml(title)}</title>`,
    `<meta name="description" content="${escapeHtml(description)}" />`,
    '<meta name="application-name" content="OpenDesign" />',
    '<meta name="apple-mobile-web-app-title" content="OpenDesign" />',
    '<meta name="robots" content="index, follow" />',
    `<link rel="canonical" href="${escapeHtml(canonicalUrl)}" />`,
    '<meta name="color-scheme" content="light dark" />',
    '<meta name="twitter:card" content="summary_large_image" />',
    `<meta name="twitter:title" content="${escapeHtml(title)}" />`,
    `<meta name="twitter:description" content="${escapeHtml(description)}" />`,
    `<meta name="twitter:image" content="${escapeHtml(ogImage)}" />`,
    `<meta property="og:type" content="${ogType}" />`,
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

  // Switch html lang to en for international SEO pages when metadata was replaced.
  next = next.replace(/<html\s+lang="[^"]*"/i, '<html lang="en"');

  // Inject crawlable semantic summary inside #root (replaced automatically when React mounts).
  const ssrSummary = isDetail
    ? [
        '<main data-seo-ssr="true" style="max-width:760px;margin:48px auto;padding:0 24px;font-family:system-ui,sans-serif;color:#e5e7eb;">',
        `<h1>${escapeHtml(item!.title)}</h1>`,
        `<p>${escapeHtml(description)}</p>`,
        `<p>By ${escapeHtml(item!.authorName)} · Category: ${escapeHtml(categoryLabel(item!.category))}${item!.tags.length ? ` · Tags: ${escapeHtml(item!.tags.join(', '))}` : ''}</p>`,
        item!.sourceRepoUrl
          ? `<p>Open-source repository: <a href="${escapeHtml(item!.sourceRepoUrl)}" rel="noopener noreferrer">${escapeHtml(item!.sourceRepoUrl)}</a>${item!.sourceLicense ? ` (${escapeHtml(item!.sourceLicense)})` : ''}</p>`
          : '',
        '</main>',
      ].join('')
    : [
        '<main data-seo-ssr="true" style="max-width:760px;margin:48px auto;padding:0 24px;font-family:system-ui,sans-serif;color:#e5e7eb;">',
        '<h1>Free HTML Hosting &amp; Interactive Creation Community</h1>',
        `<p>${escapeHtml(HUB_DESCRIPTION)}</p>`,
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
  return [
    'User-agent: *',
    'Allow: /html-explore',
    'Allow: /html-explore/',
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

export function renderHtmlCommunitySitemapXml(origin: string, items: readonly HtmlCommunityItem[]): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const nowIso = new Date().toISOString();
  const urls: string[] = [
    `  <url>\n    <loc>${escapeXml(`${cleanOrigin}/html-explore`)}</loc>\n    <lastmod>${nowIso}</lastmod>\n    <changefreq>daily</changefreq>\n    <priority>1.0</priority>\n  </url>`,
  ];

  const seen = new Set<string>();
  for (const item of items) {
    if (!item?.id || seen.has(item.id)) continue;
    if (item.visibility === 'private') continue;
    seen.add(item.id);
    const lastmod = new Date(item.updatedAt || item.publishedAt || item.createdAt || Date.now()).toISOString();
    const loc = `${cleanOrigin}/html-explore/${encodeURIComponent(item.id)}`;
    urls.push(
      `  <url>\n    <loc>${escapeXml(loc)}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>${item.moderationStatus === 'featured' ? '0.8' : '0.6'}</priority>\n  </url>`,
    );
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls,
    '</urlset>',
    '',
  ].join('\n');
}
