import type { Envelope } from '@sentry/core';

// Apply the same request URL policy to raw attributes and serialized envelopes.
const queryAttribute = /^(?:url\.(?:query|fragment)|http\.query)$/i;
const urlAttribute = /^(?:url\.(?:full|original|path)|http\.(?:url|target))$/i;

function cleanText(text: string, field: string, parent: string): string {
  if (parent === 'frames' && (field === 'filename' || field === 'abs_path')) {
    return text.split(/[?#]/, 1)[0];
  }
  if (urlAttribute.test(field) ||
      (parent === 'navigation' && (field === 'from' || field === 'to')) ||
      (parent === 'headers' && /^(?:location|referer|referrer)$/i.test(field)) ||
      (field === 'url' && (parent === 'request' || parent === 'data'))) {
    const path = text.split(/[?#]/, 1)[0];
    return path.replace(/^https?:\/\/[^/]+/i, '') || '/';
  }
  if (!text.includes('?') && !text.includes('#')) return text;
  return text.replace(/[^\s"<>]+/g, token => {
    const end = token.search(/[?#]/);
    if (end < 0) return token;
    const path = token.slice(0, end);
    if (!path.includes('/') && !/^[^#?]+\?[^=]+=/.test(token)) return token;
    return path.replace(/^https?:\/\/[^/]+/i, '') || '/';
  });
}

function cleanRequestUrls<T>(value: T): T {
  function clean(input: unknown, field: string, parent: string, depth: number): unknown {
    if (typeof input === 'string') return cleanText(input, field, parent);
    if (typeof input === 'function') return undefined;
    if (!input || typeof input !== 'object') return input;
    if (depth > 24) return undefined;
    if (input instanceof URL) return input.pathname;
    if (Array.isArray(input)) return input.map(item => clean(item, field, parent, depth + 1));
    if (input instanceof Date) return Date.prototype.toISOString.call(input);
    // Snapshot enumerable fields so later serialization cannot restore raw URLs
    // through a custom prototype or toJSON method.
    const entries = Object.entries(input);
    const navigation = entries.some(([key, child]) => key === 'category' && child === 'navigation');
    return Object.fromEntries(entries.flatMap(([key, child]) => {
      if (queryAttribute.test(key) || (field === 'request' && /^(?:query_string|queryString)$/i.test(key))) return [];
      const childField = navigation && key === 'data' ? 'navigation'
        : key === 'value' && urlAttribute.test(field) ? field : key;
      return [[key, clean(child, childField, field, depth + 1)]];
    }));
  }
  return clean(value, '', '', 0) as T;
}

// Include SDK callbacks and property access in the same failure boundary.
// Never report the original error through the pipeline currently being cleaned.
export function tryCleanRequestUrls<T>(read: () => T) {
  try {
    return { ok: true, value: cleanRequestUrls(read()) } as const;
  } catch {
    return { ok: false } as const;
  }
}

// Sentry 11 falls back to the original span on a null callback result. Preserve
// the prior filter through its object copies until the final envelope is built.
export const excludedSpan = Symbol('excludedSpan');

function cleanBatch(items: unknown[]): unknown[] {
  const kept: unknown[] = [];
  for (let i = 0; i < items.length; i++) {
    const result = tryCleanRequestUrls(() => {
      const item = items[i];
      return item && typeof item === 'object' && !(excludedSpan in item) ? item : null;
    });
    if (result.ok && result.value) kept.push(result.value);
  }
  return kept;
}

export function cleanBrowserEnvelope(envelope: Envelope): void {
  try {
    envelope[0] = cleanRequestUrls(envelope[0]);
    const items = envelope[1];
    for (let i = items.length - 1; i >= 0; i--) {
      try {
        const [header, payload] = items[i];
        if (header.type === 'attachment') continue;
        const cleanedHeader = cleanRequestUrls(header);
        if ('item_count' in cleanedHeader && typeof payload === 'object' && 'items' in payload) {
          const { items: batch, ...metadata } = payload;
          const records = cleanBatch(batch);
          if (!records.length) {
            items.splice(i, 1);
            continue;
          }
          items[i] = [
            { ...cleanedHeader, item_count: records.length },
            { ...cleanRequestUrls(metadata), items: records },
          ] as typeof items[number];
        } else {
          items[i] = [cleanedHeader, cleanRequestUrls(payload)] as typeof items[number];
        }
      } catch {
        items.splice(i, 1);
      }
    }
  } catch {
    // The SDK skips empty envelopes. Never hand an unsanitized header to transport.
    envelope[0] = {};
    envelope[1] = [];
  }
}
