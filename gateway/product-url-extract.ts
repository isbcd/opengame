import { lookup } from 'node:dns/promises';
import net from 'node:net';

export type ExtractedProductData = {
  status: 'extracted' | 'partial' | 'blocked';
  url: string;
  finalUrl: string;
  domain: string;
  productName?: string;
  brand?: string;
  description?: string;
  salePrice?: string;
  originalPrice?: string;
  currency?: string;
  images: string[];
  reviews: string[];
  sourceKind: 'json-ld' | 'naver-state' | 'opengraph' | 'none';
  reason?: string;
};

const MAX_URL_LENGTH = 2000;
const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 8500;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const BLOCKED_HOST_RE = /^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.localdomain)$/i;
const BOT_CHALLENGE_RE = /(captcha|access\s+denied|are\s+you\s+a\s+human|robot\s+check|verify\s+you\s+are\s+human|cloudflare|datadome|px-captcha|비정상적인\s*접근|자동입력\s*방지)/i;
const SKIP_IMAGE_RE = /(\.svg(\?|$)|spacer|pixel|blank|favicon|logo-small|sprite|1x1|tracking|analytics|badge|icon[_-])/i;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(n => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some(n => !Number.isFinite(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('::ffff:')) {
    const mapped = lower.slice(7);
    if (net.isIPv4(mapped)) return isPrivateIpv4(mapped);
  }
  const firstHextet = Number.parseInt(lower.split(':')[0] || '0', 16);
  if (!Number.isFinite(firstHextet)) return true;
  if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((firstHextet & 0xff00) === 0xff00) return true; // multicast
  return false;
}

export function isPrivateIpAddress(address: string): boolean {
  const kind = net.isIP(address);
  if (kind === 4) return isPrivateIpv4(address);
  if (kind === 6) return isPrivateIpv6(address);
  return true;
}

export async function validatePublicHttpUrl(rawUrl: string): Promise<URL> {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) {
    throw new Error('INVALID_URL');
  }
  const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error('INVALID_URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('UNSAFE_URL');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname || !hostname.includes('.') || BLOCKED_HOST_RE.test(hostname)) {
    throw new Error('PRIVATE_HOST_BLOCKED');
  }
  if (net.isIP(hostname)) {
    if (isPrivateIpAddress(hostname)) throw new Error('PRIVATE_HOST_BLOCKED');
    return parsed;
  }
  let resolved: { address: string }[];
  try {
    resolved = await lookup(hostname, { all: true });
  } catch {
    throw new Error('DNS_LOOKUP_FAILED');
  }
  if (!resolved.length || resolved.some(entry => isPrivateIpAddress(entry.address))) {
    throw new Error('PRIVATE_HOST_BLOCKED');
  }
  return parsed;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number.parseInt(code, 10);
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const n = Number.parseInt(hex, 16);
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : '';
    });
}

function cleanText(raw: unknown, maxLen = 400): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = decodeHtmlEntities(raw.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1).trim()}…` : cleaned;
}

export function formatCurrencyPrice(amount: unknown, currency?: string): string | undefined {
  if (amount === null || amount === undefined) return undefined;
  const str = String(amount).trim();
  if (!str) return undefined;
  const numeric = Number(str.replace(/,/g, ''));
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return str.length <= 40 ? str : undefined;
  }
  const cur = (currency || '').toUpperCase().trim();
  const formatted = Number.isInteger(numeric)
    ? numeric.toLocaleString('en-US')
    : numeric.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (cur === 'KRW' || cur === '₩') return `₩${formatted}`;
  if (cur === 'USD' || cur === '$') return `$${formatted}`;
  if (cur === 'CNY' || cur === 'RMB' || cur === '¥') return `¥${formatted}`;
  if (cur === 'JPY') return `¥${formatted}`;
  if (cur === 'EUR') return `€${formatted}`;
  if (cur === 'GBP') return `£${formatted}`;
  return cur ? `${cur} ${formatted}` : formatted;
}

function resolveAbsoluteImage(raw: unknown, baseUrl: URL): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('data:') || SKIP_IMAGE_RE.test(trimmed)) return null;
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (!['http:', 'https:'].includes(resolved.protocol)) return null;
    return resolved.href;
  } catch {
    return null;
  }
}

function extractMetaMap(html: string): Map<string, string> {
  const map = new Map<string, string>();
  const metaRe = /<meta\s+[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = metaRe.exec(html)) !== null) {
    const tag = match[0];
    const keyMatch = /\b(?:property|name)\s*=\s*["']([^"']+)["']/i.exec(tag);
    const valMatch = /\bcontent\s*=\s*["']([^"']*)["']/i.exec(tag);
    if (keyMatch && valMatch) {
      const key = keyMatch[1].toLowerCase().trim();
      const val = decodeHtmlEntities(valMatch[1]).trim();
      if (val && !map.has(key)) map.set(key, val);
    }
  }
  return map;
}

function findProductObjectsInJsonLd(node: unknown, found: Record<string, unknown>[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) findProductObjectsInJsonLd(item, found);
    return;
  }
  const obj = node as Record<string, unknown>;
  const rawType = obj['@type'];
  const types = Array.isArray(rawType) ? rawType : [rawType];
  if (types.some(t => typeof t === 'string' && /product/i.test(t))) {
    found.push(obj);
  }
  if (obj['@graph']) findProductObjectsInJsonLd(obj['@graph'], found);
  if (obj.mainEntity) findProductObjectsInJsonLd(obj.mainEntity, found);
}

function collectJsonLdImages(imageField: unknown, baseUrl: URL, out: string[]): void {
  if (!imageField) return;
  if (typeof imageField === 'string') {
    const url = resolveAbsoluteImage(imageField, baseUrl);
    if (url) out.push(url);
    return;
  }
  if (Array.isArray(imageField)) {
    for (const entry of imageField) collectJsonLdImages(entry, baseUrl, out);
    return;
  }
  if (typeof imageField === 'object') {
    const obj = imageField as Record<string, unknown>;
    collectJsonLdImages(obj.url ?? obj.contentUrl, baseUrl, out);
  }
}

function extractNaverPreloadedState(html: string, baseUrl: URL): Partial<ExtractedProductData> | null {
  const marker = /window\.__PRELOADED_STATE__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/i.exec(html);
  if (!marker?.[1]) return null;
  try {
    const state = JSON.parse(marker[1]) as Record<string, unknown>;
    const productWrap = (state.product ?? state.simpleProduct ?? state.productDetail) as Record<string, unknown> | undefined;
    const product = (productWrap?.A ?? productWrap?.product ?? productWrap) as Record<string, unknown> | undefined;
    if (!product || typeof product !== 'object') return null;

    const images: string[] = [];
    const rep = (product.representativeImageUrl ?? (product.representativeImage as Record<string, unknown> | undefined)?.url) as string | undefined;
    const repUrl = resolveAbsoluteImage(rep, baseUrl);
    if (repUrl) images.push(repUrl);
    const gallery = Array.isArray(product.productImages) ? product.productImages : [];
    for (const entry of gallery) {
      if (entry && typeof entry === 'object') {
        const u = resolveAbsoluteImage((entry as Record<string, unknown>).url, baseUrl);
        if (u) images.push(u);
      }
    }

    const channel = (product.channel ?? state.channel) as Record<string, unknown> | undefined;
    const salePriceRaw = product.discountedSalePrice ?? product.dispSalePrice ?? product.salePrice;
    const origPriceRaw = product.salePrice && product.discountedSalePrice && Number(product.salePrice) > Number(product.discountedSalePrice)
      ? product.salePrice
      : undefined;

    const noticeView = product.productInfoProvidedNoticeView as Record<string, unknown> | undefined;
    const seoInfo = product.seoInfo as Record<string, unknown> | undefined;
    return {
      productName: cleanText(product.name ?? product.dispName, 120),
      brand: cleanText(channel?.channelName ?? product.brandName, 80),
      description: cleanText(noticeView?.summary ?? seoInfo?.metaDescription, 400),
      salePrice: formatCurrencyPrice(salePriceRaw, 'KRW'),
      originalPrice: formatCurrencyPrice(origPriceRaw, 'KRW'),
      currency: 'KRW',
      images,
      sourceKind: 'naver-state',
    };
  } catch {
    return null;
  }
}

export function parseProductHtml(html: string, rawUrl: string, finalUrlStr: string): ExtractedProductData {
  const finalUrl = new URL(finalUrlStr);
  const domain = finalUrl.hostname.replace(/^www\./i, '');
  const images: string[] = [];
  const reviews: string[] = [];

  let productName: string | undefined;
  let brand: string | undefined;
  let description: string | undefined;
  let salePrice: string | undefined;
  let originalPrice: string | undefined;
  let currency: string | undefined;
  let sourceKind: ExtractedProductData['sourceKind'] = 'none';

  // 1. Naver SmartStore / Shopping preloaded state
  const naverData = extractNaverPreloadedState(html, finalUrl);
  if (naverData?.productName || (naverData?.images && naverData.images.length > 0)) {
    productName = naverData.productName;
    brand = naverData.brand;
    description = naverData.description;
    salePrice = naverData.salePrice;
    originalPrice = naverData.originalPrice;
    currency = naverData.currency;
    if (naverData.images) images.push(...naverData.images);
    sourceKind = 'naver-state';
  }

  // 2. JSON-LD Product schema
  const ldRe = /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let ldMatch: RegExpExecArray | null;
  while ((ldMatch = ldRe.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(ldMatch[1].trim());
      const products: Record<string, unknown>[] = [];
      findProductObjectsInJsonLd(parsed, products);
      for (const prod of products) {
        if (!productName) productName = cleanText(prod.name, 120);
        if (!description) description = cleanText(prod.description, 450);
        if (!brand) {
          const b = prod.brand as Record<string, unknown> | string | undefined;
          brand = cleanText(typeof b === 'string' ? b : b?.name, 80);
        }
        collectJsonLdImages(prod.image, finalUrl, images);
        const offers = Array.isArray(prod.offers) ? prod.offers[0] : prod.offers;
        if (offers && typeof offers === 'object') {
          const offerObj = offers as Record<string, unknown>;
          const cur = typeof offerObj.priceCurrency === 'string' ? offerObj.priceCurrency : currency;
          if (cur) currency = cur;
          if (!salePrice) {
            salePrice = formatCurrencyPrice(offerObj.price ?? offerObj.lowPrice, cur);
          }
          if (!originalPrice && offerObj.highPrice && offerObj.lowPrice && Number(offerObj.highPrice) > Number(offerObj.lowPrice)) {
            originalPrice = formatCurrencyPrice(offerObj.highPrice, cur);
          }
        }
        const rawReviews = Array.isArray(prod.review) ? prod.review : prod.review ? [prod.review] : [];
        for (const rev of rawReviews.slice(0, 5)) {
          if (rev && typeof rev === 'object') {
            const body = cleanText((rev as Record<string, unknown>).reviewBody ?? (rev as Record<string, unknown>).description, 220);
            if (body) reviews.push(body);
          }
        }
        if (sourceKind === 'none') sourceKind = 'json-ld';
      }
    } catch {
      // Ignore malformed JSON-LD block
    }
  }

  // 3. OpenGraph / Meta fallback
  const meta = extractMetaMap(html);
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!productName) {
    productName = cleanText(meta.get('og:title') ?? meta.get('twitter:title') ?? titleMatch?.[1], 120);
  }
  if (!description) {
    description = cleanText(meta.get('og:description') ?? meta.get('twitter:description') ?? meta.get('description'), 450);
  }
  if (!brand) {
    brand = cleanText(meta.get('og:site_name') ?? meta.get('product:brand'), 80);
  }
  if (!salePrice) {
    const metaPrice = meta.get('product:price:amount') ?? meta.get('og:price:amount');
    const metaCur = meta.get('product:price:currency') ?? meta.get('og:price:currency') ?? currency;
    if (metaCur) currency = metaCur;
    salePrice = formatCurrencyPrice(metaPrice, metaCur);
  }
  const ogImg = resolveAbsoluteImage(meta.get('og:image') ?? meta.get('og:image:secure_url') ?? meta.get('twitter:image'), finalUrl);
  if (ogImg) images.push(ogImg);

  if (sourceKind === 'none' && (productName || description || images.length > 0)) {
    sourceKind = 'opengraph';
  }

  // Deduplicate images (preserve order, cap at 6)
  const dedupImages = [...new Set(images)].slice(0, 6);
  const dedupReviews = [...new Set(reviews)].slice(0, 5);

  const hasCoreInfo = Boolean(productName || description || dedupImages.length > 0);
  const looksBlocked = !hasCoreInfo && BOT_CHALLENGE_RE.test(html);
  if (looksBlocked) {
    return {
      status: 'blocked',
      url: rawUrl,
      finalUrl: finalUrl.href,
      domain,
      images: [],
      reviews: [],
      sourceKind: 'none',
      reason: 'TARGET_ANTI_BOT_CHALLENGE',
    };
  }

  const status: ExtractedProductData['status'] =
    productName && (dedupImages.length > 0 || description || salePrice)
      ? 'extracted'
      : hasCoreInfo
        ? 'partial'
        : 'blocked';

  return {
    status,
    url: rawUrl,
    finalUrl: finalUrl.href,
    domain,
    ...(productName ? { productName } : {}),
    ...(brand ? { brand } : {}),
    ...(description ? { description } : {}),
    ...(salePrice ? { salePrice } : {}),
    ...(originalPrice ? { originalPrice } : {}),
    ...(currency ? { currency } : {}),
    images: dedupImages,
    reviews: dedupReviews,
    sourceKind,
    ...(status === 'blocked' ? { reason: 'NO_PRODUCT_METADATA_FOUND' } : {}),
  };
}

async function readBoundedBuffer(response: Response, maxBytes: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      chunks.push(value.subarray(0, Math.max(0, value.byteLength - (total - maxBytes))));
      break;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function fetchWithSafeRedirects(rawUrl: string, accept: string): Promise<{ response: Response; finalUrl: URL }> {
  let current = await validatePublicHttpUrl(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetch(current.href, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: accept,
        'Accept-Language': 'ko-KR,ko;q=0.9,zh-CN;q=0.8,en-US;q=0.7,en;q=0.6',
      },
    });
    if (response.status >= 300 && response.status < 400) {
      const loc = response.headers.get('location');
      if (!loc || hop === MAX_REDIRECTS) {
        return { response, finalUrl: current };
      }
      current = await validatePublicHttpUrl(new URL(loc, current).href);
      continue;
    }
    return { response, finalUrl: current };
  }
  throw new Error('TOO_MANY_REDIRECTS');
}

export async function extractProductFromUrl(rawUrl: string): Promise<ExtractedProductData> {
  const validated = await validatePublicHttpUrl(rawUrl);
  const domain = validated.hostname.replace(/^www\./i, '');
  try {
    const { response, finalUrl } = await fetchWithSafeRedirects(
      validated.href,
      'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    );
    if (response.status === 403 || response.status === 429 || response.status === 503) {
      return {
        status: 'blocked',
        url: validated.href,
        finalUrl: finalUrl.href,
        domain: finalUrl.hostname.replace(/^www\./i, ''),
        images: [],
        reviews: [],
        sourceKind: 'none',
        reason: `HTTP_${response.status}`,
      };
    }
    if (!response.ok) {
      return {
        status: 'blocked',
        url: validated.href,
        finalUrl: finalUrl.href,
        domain: finalUrl.hostname.replace(/^www\./i, ''),
        images: [],
        reviews: [],
        sourceKind: 'none',
        reason: `HTTP_${response.status}`,
      };
    }
    const contentType = response.headers.get('content-type') || '';
    if (contentType && !/(text\/html|application\/xhtml|text\/plain|application\/json)/i.test(contentType)) {
      return {
        status: 'blocked',
        url: validated.href,
        finalUrl: finalUrl.href,
        domain,
        images: [],
        reviews: [],
        sourceKind: 'none',
        reason: 'UNSUPPORTED_CONTENT_TYPE',
      };
    }
    const buffer = await readBoundedBuffer(response, MAX_HTML_BYTES);
    const html = buffer.toString('utf8');
    return parseProductHtml(html, validated.href, finalUrl.href);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'FETCH_FAILED';
    return {
      status: 'blocked',
      url: validated.href,
      finalUrl: validated.href,
      domain,
      images: [],
      reviews: [],
      sourceKind: 'none',
      reason,
    };
  }
}

export async function fetchPublicImageBytes(rawUrl: string): Promise<{ bytes: Buffer; mimeType: string; filename: string }> {
  const { response, finalUrl } = await fetchWithSafeRedirects(rawUrl, 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8');
  if (!response.ok) {
    throw new Error(`IMAGE_FETCH_HTTP_${response.status}`);
  }
  const rawMime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!rawMime.startsWith('image/') || rawMime === 'image/svg+xml') {
    throw new Error('UNSUPPORTED_IMAGE_MIME');
  }
  const bytes = await readBoundedBuffer(response, MAX_IMAGE_BYTES);
  if (!bytes.length) throw new Error('EMPTY_IMAGE');
  const ext = rawMime === 'image/png' ? 'png' : rawMime === 'image/webp' ? 'webp' : rawMime === 'image/gif' ? 'gif' : 'jpg';
  const base = finalUrl.pathname.split('/').pop()?.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 48) || `product.${ext}`;
  const filename = /\.[a-z0-9]{2,5}$/i.test(base) ? base : `${base}.${ext}`;
  return { bytes, mimeType: rawMime, filename };
}
