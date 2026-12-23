import type { Envelope } from '@sentry/core';

// Apply the same request URL policy to raw attributes and serialized envelopes.
const queryField = /^(?:url\.(?:query|fragment)|http\.query|query_string|queryString)$/i;
const urlField = /^(?:url|url\.(?:full|original|path)|http\.(?:url|target)|location|referer|referrer|from|to|filename|abs_path)$/i;

function cleanText(text: string, field: string): string {
  if (urlField.test(field)) {
    const path = text.split(/[?#]/, 1)[0];
    return path.replace(/^https?:\/\/[^/]+/i, '') || '/';
  }
  if (!text.includes('?') && !text.includes('#')) return text;
  return text.replace(/[^\s"'<>]+/g, token => {
    const end = token.search(/[?#]/);
    if (end < 0) return token;
    const path = token.slice(0, end);
    if (!path.includes('/') && !/^[^#?]+\?[^=]+=/.test(token)) return token;
    return path.replace(/^https?:\/\/[^/]+/i, '') || '/';
  });
}

export function cleanRequestUrls<T>(value: T): T {
  function clean(input: unknown, field: string, depth: number): unknown {
    if (typeof input === 'string') return cleanText(input, field);
    if (typeof input === 'function') return undefined;
    if (!input || typeof input !== 'object') return input;
    if (depth > 24) return undefined;
    if (input instanceof URL) return input.pathname;
    if (Array.isArray(input)) return input.map(item => clean(item, field, depth + 1));
    if (input instanceof Date) return Date.prototype.toISOString.call(input);
    // Snapshot enumerable fields so later serialization cannot restore raw URLs
    // through a custom prototype or toJSON method.
    const entries = Object.entries(input).filter(([key]) => !queryField.test(key));
    return Object.fromEntries(entries.map(([key, child]) =>
      [key, clean(child, key === 'value' && urlField.test(field) ? field : key, depth + 1)]));
  }
  return clean(value, '', 0) as T;
}

// Sentry 11 falls back to the original span on a null callback result. Preserve
// the prior filter through its object copies until the final envelope is built.
export const excludedSpan = Symbol('excludedSpan');

function cleanBatch(items: unknown[]): unknown[] {
  const kept: unknown[] = [];
  for (let i = 0; i < items.length; i++) {
    try {
      const item = items[i];
      if (!item || typeof item !== 'object' || excludedSpan in item) continue;
      kept.push(cleanRequestUrls(item));
    } catch {
      // A malformed record must not prevent delivery of its siblings.
    }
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
