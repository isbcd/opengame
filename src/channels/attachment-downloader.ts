import { lookup as nodeDnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type DnsLookupAddress = { address: string; family?: number };
export type SafeDownloadOptions = {
  fetchImpl?: typeof fetch;
  dnsLookup?: (hostname: string) => Promise<DnsLookupAddress | readonly DnsLookupAddress[]>;
  maxBytes?: number;
  timeoutMs?: number;
};

export const MAX_CHANNEL_ATTACHMENT_BYTES = 15 * 1024 * 1024;
export const DEFAULT_CHANNEL_ATTACHMENT_TIMEOUT_MS = 15_000;

export function isPrivateAddress(address: string): boolean {
  const normalized = address.toLowerCase().replace(/^\[|\]$/g, '');
  if (normalized.startsWith('::ffff:') && isIP(normalized.slice(7)) === 4) return isPrivateAddress(normalized.slice(7));
  if (isIP(normalized) === 4) {
    const [a, b] = normalized.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return normalized === '::' || normalized === '::1' || normalized.startsWith('fc') || normalized.startsWith('fd')
    || normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb');
}

export async function downloadInboundAttachment(rawUrl: string, options: SafeDownloadOptions = {}): Promise<Buffer> {
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:') throw new Error('Attachment URL must use HTTPS');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new Error('Attachment host is a private address');
  } else {
    const lookup = options.dnsLookup ?? (async (hostname: string) => nodeDnsLookup(hostname, { all: true }));
    const verifyDns = async () => {
      const resolved = await lookup(host);
      const addresses = Array.isArray(resolved) ? resolved : [resolved];
      if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address))) {
        throw new Error('Attachment host resolves to a private address');
      }
      return addresses;
    };
    await verifyDns();
    // Re-verify DNS right before connecting to catch DNS rebinding flips to private/loopback IPs.
    await verifyDns();
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Attachment download timed out')), options.timeoutMs ?? DEFAULT_CHANNEL_ATTACHMENT_TIMEOUT_MS);
  try {
    const response = await (options.fetchImpl ?? fetch)(url, { redirect: 'error', signal: controller.signal });
    if (response.status >= 300 && response.status < 400) throw new Error(`Attachment redirect blocked (${response.status})`);
    if (!response.ok || !response.body) throw new Error(`Attachment download failed (${response.status})`);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > (options.maxBytes ?? MAX_CHANNEL_ATTACHMENT_BYTES)) {
        await response.body.cancel().catch(() => {});
        controller.abort(new Error('Attachment exceeds 15MB limit'));
        throw new Error('Attachment exceeds 15MB limit');
      }
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks, size);
  } finally { clearTimeout(timer); }
}
