import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import qrcodeGenerator from 'qrcode-generator';
import { chunkChannelText, type ChannelBotIdentity, type ChannelTestResult } from '../../../shared/channels.ts';
import { CloudError } from '../../contracts/errors.ts';
import { OPENDESIGN_BRAND } from '../brand.ts';
import { decryptWecomPayload, verifyWecomSignature } from '../crypto.ts';
import type {
  ActiveChannelTransport,
  AdapterInboundCallbacks,
  AdapterRuntimeOptions,
  ChannelAdapter,
  DecryptedChannel,
  InboundChannelEvent,
  OutboundChannelMessage,
  WebhookHttpInput,
  WebhookHttpOutput,
} from '../types.ts';

export const DEFAULT_ILINK_BASE_URL = 'https://ilinkai.weixin.qq.com';
export const ILINK_CHANNEL_VERSION = '1.0.3';
export const ILINK_CONTEXT_TOKEN_TTL_MS = 23 * 60 * 60 * 1000;
export const ILINK_TYPING_TICKET_TTL_MS = 2 * 60 * 60 * 1000;
const ILINK_SEND_TIMEOUT_MS = 15_000;
const ILINK_TYPING_TIMEOUT_MS = 5_000;
const MAX_CACHED_CONTEXT_TOKENS = 500;
const WECOM_API_BASE = 'https://qyapi.weixin.qq.com';

type CachedIlinkContextEntry = {
  accountScope: string;
  peerId: string;
  token: string;
  expiresAt: number;
};

type CachedIlinkTypingEntry = {
  accountScope: string;
  peerId: string;
  ticket: string;
  expiresAt: number;
};

const wecomTokenCache = new Map<string, { token: string; expiresAt: number }>();
const ilinkContextTokens = new Map<string, CachedIlinkContextEntry>();
const ilinkTypingTickets = new Map<string, CachedIlinkTypingEntry>();
let ilinkNowMs: () => number = () => Date.now();

export function setWechatIlinkNowForTests(fn: (() => number) | null): void {
  ilinkNowMs = fn ?? (() => Date.now());
}

export function clearWechatIlinkContextCache(): void {
  ilinkContextTokens.clear();
  ilinkTypingTickets.clear();
}

const LOSSLESS_ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id']);

type IlinkResponseBody = {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  message_id?: string | number;
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
  typing_ticket?: string;
  msgs?: Array<Record<string, unknown>>;
};

function ilinkAccountScope(channel: Pick<DecryptedChannel, 'id' | 'credentials'>): string {
  const botId = channel.credentials.ilinkBotId?.trim() ?? '';
  const botToken = channel.credentials.ilinkBotToken?.trim() ?? '';
  const tokenFingerprint = botToken
    ? createHash('sha256').update(botToken).digest('hex').slice(0, 16)
    : 'no-token';
  return JSON.stringify([channel.id, botId, tokenFingerprint]);
}

function ilinkContextKey(accountScope: string, peerId: string): string {
  return JSON.stringify([accountScope, peerId]);
}

function pruneExpiredIlinkContextTokens(now: number): void {
  for (const [key, entry] of ilinkContextTokens.entries()) {
    if (entry.expiresAt <= now) {
      ilinkContextTokens.delete(key);
    }
  }
}

function cacheIlinkContextToken(accountScope: string, peerId: string, token: string): void {
  const cleanPeer = peerId.trim();
  const cleanToken = token.trim();
  if (!cleanPeer || !cleanToken) return;
  const now = ilinkNowMs();
  pruneExpiredIlinkContextTokens(now);
  const key = ilinkContextKey(accountScope, cleanPeer);
  if (ilinkContextTokens.has(key)) {
    ilinkContextTokens.delete(key);
  }
  while (ilinkContextTokens.size >= MAX_CACHED_CONTEXT_TOKENS) {
    const oldest = ilinkContextTokens.keys().next().value;
    if (!oldest) break;
    ilinkContextTokens.delete(oldest);
  }
  ilinkContextTokens.set(key, {
    accountScope,
    peerId: cleanPeer,
    token: cleanToken,
    expiresAt: now + ILINK_CONTEXT_TOKEN_TTL_MS,
  });
}

function getCachedIlinkContextToken(accountScope: string, peerId: string): string | undefined {
  const cleanPeer = peerId.trim();
  if (!cleanPeer) return undefined;
  const key = ilinkContextKey(accountScope, cleanPeer);
  const entry = ilinkContextTokens.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= ilinkNowMs()) {
    ilinkContextTokens.delete(key);
    return undefined;
  }
  if (entry.accountScope !== accountScope || entry.peerId !== cleanPeer) {
    return undefined;
  }
  return entry.token;
}

function deleteIlinkContextToken(accountScope: string, peerId: string): void {
  const cleanPeer = peerId.trim();
  if (!cleanPeer) return;
  const key = ilinkContextKey(accountScope, cleanPeer);
  ilinkContextTokens.delete(key);
  ilinkTypingTickets.delete(key);
}

function clearIlinkContextTokens(accountScope: string): void {
  for (const [key, entry] of [...ilinkContextTokens.entries()]) {
    if (entry.accountScope === accountScope) {
      ilinkContextTokens.delete(key);
    }
  }
  for (const [key, entry] of [...ilinkTypingTickets.entries()]) {
    if (entry.accountScope === accountScope) {
      ilinkTypingTickets.delete(key);
    }
  }
}

function pruneExpiredIlinkTypingTickets(now: number): void {
  for (const [key, entry] of ilinkTypingTickets.entries()) {
    if (entry.expiresAt <= now) {
      ilinkTypingTickets.delete(key);
    }
  }
}

function cacheIlinkTypingTicket(accountScope: string, peerId: string, ticket: string): void {
  const cleanPeer = peerId.trim();
  const cleanTicket = ticket.trim();
  if (!cleanPeer || !cleanTicket) return;
  const now = ilinkNowMs();
  pruneExpiredIlinkTypingTickets(now);
  const key = ilinkContextKey(accountScope, cleanPeer);
  if (ilinkTypingTickets.has(key)) {
    ilinkTypingTickets.delete(key);
  }
  while (ilinkTypingTickets.size >= MAX_CACHED_CONTEXT_TOKENS) {
    const oldest = ilinkTypingTickets.keys().next().value;
    if (!oldest) break;
    ilinkTypingTickets.delete(oldest);
  }
  ilinkTypingTickets.set(key, {
    accountScope,
    peerId: cleanPeer,
    ticket: cleanTicket,
    expiresAt: now + ILINK_TYPING_TICKET_TTL_MS,
  });
}

function getCachedIlinkTypingTicket(accountScope: string, peerId: string): string | undefined {
  const cleanPeer = peerId.trim();
  if (!cleanPeer) return undefined;
  const key = ilinkContextKey(accountScope, cleanPeer);
  const entry = ilinkTypingTickets.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= ilinkNowMs()) {
    ilinkTypingTickets.delete(key);
    return undefined;
  }
  if (entry.accountScope !== accountScope || entry.peerId !== cleanPeer) {
    return undefined;
  }
  return entry.ticket;
}

class WechatIlinkApiError extends Error {
  readonly ret?: number;
  readonly errcode?: number;

  constructor(message: string, codes?: { ret?: number; errcode?: number }) {
    super(message);
    this.name = 'WechatIlinkApiError';
    this.ret = codes?.ret;
    this.errcode = codes?.errcode;
  }
}

class WechatIlinkSessionExpiredError extends WechatIlinkApiError {
  constructor(message: string, codes?: { ret?: number; errcode?: number }) {
    super(message, codes);
    this.name = 'WechatIlinkSessionExpiredError';
  }
}

function ilinkBaseInfo(): { channel_version: string } {
  return { channel_version: ILINK_CHANNEL_VERSION };
}

/**
 * Quote uint64 identifiers before JSON.parse so precision is preserved.
 * Scans JSON structure so literals inside string values (e.g. user chat text)
 * are never rewritten.
 */
function quoteLosslessIlinkIds(rawText: string): string {
  let output = '';
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++];
      continue;
    }

    const stringStart = index;
    index++;
    let escaped = false;
    while (index < rawText.length) {
      const char = rawText[index++];
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        break;
      }
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;

    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? '')) cursor++;
    if (rawText[cursor] !== ':') continue;

    let key: unknown;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== 'string' || !LOSSLESS_ID_FIELDS.has(key)) continue;

    output += rawText.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(rawText[cursor] ?? '')) {
      output += rawText[cursor++];
    }
    const numberStart = cursor;
    if (rawText[cursor] === '-') cursor++;
    while (/\d/.test(rawText[cursor] ?? '')) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === '-')) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return output;
}

function parseIlinkJson(rawText: string): IlinkResponseBody {
  const trimmed = rawText.trim();
  if (!trimmed) return {};
  const parsed: unknown = JSON.parse(quoteLosslessIlinkIds(trimmed));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected a JSON object');
  }
  return parsed as IlinkResponseBody;
}

function formatIlinkRejection(action: string, data: IlinkResponseBody): string {
  const parts: string[] = [];
  if (typeof data.ret === 'number') parts.push(`ret=${data.ret}`);
  if (typeof data.errcode === 'number') parts.push(`errcode=${data.errcode}`);
  const detail = typeof data.errmsg === 'string' && data.errmsg.trim() ? data.errmsg.trim() : '';
  if (parts.length > 0 && detail) return `WeChat ${action} rejected (${parts.join(', ')}: ${detail})`;
  if (parts.length > 0) return `WeChat ${action} rejected (${parts.join(', ')})`;
  if (detail) return `WeChat ${action} rejected: ${detail}`;
  return `WeChat ${action} rejected`;
}

async function parseIlinkResponse(res: Response, action: string): Promise<IlinkResponseBody> {
  if (res.status === 401 || res.status === 403) {
    throw new WechatIlinkSessionExpiredError('WeChat session expired or unauthorized. Please re-scan the QR code.');
  }
  const rawText = await res.text();
  let data: IlinkResponseBody;
  try {
    data = parseIlinkJson(rawText);
  } catch {
    if (!res.ok) {
      throw new Error(`WeChat ${action} failed (HTTP ${res.status})`);
    }
    throw new Error(`WeChat ${action} returned invalid JSON (HTTP ${res.status})`);
  }
  if (!res.ok) {
    const codeParts: string[] = [];
    if (typeof data.ret === 'number') codeParts.push(`ret=${data.ret}`);
    if (typeof data.errcode === 'number') codeParts.push(`errcode=${data.errcode}`);
    const detail = typeof data.errmsg === 'string' && data.errmsg.trim() ? data.errmsg.trim() : '';
    const suffix = [codeParts.join(', '), detail].filter(Boolean).join(': ');
    throw new Error(suffix ? `WeChat ${action} failed (HTTP ${res.status}, ${suffix})` : `WeChat ${action} failed (HTTP ${res.status})`);
  }
  if (data.ret === -14 || data.errcode === -14) {
    throw new WechatIlinkSessionExpiredError('WeChat session expired (code -14). Please re-scan the QR code.', {
      ret: data.ret,
      errcode: data.errcode,
    });
  }
  if ((typeof data.ret === 'number' && data.ret !== 0) || (typeof data.errcode === 'number' && data.errcode !== 0)) {
    throw new WechatIlinkApiError(formatIlinkRejection(action, data), {
      ret: data.ret,
      errcode: data.errcode,
    });
  }
  if (data.ret === undefined && data.errcode === undefined && typeof data.errmsg === 'string' && data.errmsg.trim()) {
    throw new WechatIlinkApiError(`WeChat ${action} rejected: ${data.errmsg.trim()}`);
  }
  return data;
}

export function buildWechatIlinkSendPayload(input: {
  toUserId: string;
  clientId: string;
  contextToken: string;
  text: string;
}) {
  return {
    msg: {
      from_user_id: '',
      to_user_id: input.toUserId,
      client_id: input.clientId,
      message_type: 2,
      message_state: 2,
      context_token: input.contextToken,
      item_list: [
        {
          type: 1,
          text_item: {
            text: input.text,
          },
        },
      ],
    },
    base_info: ilinkBaseInfo(),
  };
}

export function randomWechatUinHeader(): string {
  const value = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(value), 'utf8').toString('base64');
}

export function validateWechatIlinkBaseUrl(raw?: string | null): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return DEFAULT_ILINK_BASE_URL;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new CloudError('SSRF_BLOCKED', 'WeChat iLink base URL must be an official HTTPS *.weixin.qq.com endpoint.', { status: 400 });
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  const isOfficialIlinkHost = hostname === 'ilinkai.weixin.qq.com' || hostname.endsWith('.weixin.qq.com');
  if (
    url.protocol !== 'https:'
    || url.username
    || url.password
    || (url.port && url.port !== '443')
    || url.search
    || url.hash
    || !hostname
    || isIP(hostname) !== 0
    || hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname.endsWith('.local')
    || hostname.endsWith('.internal')
    || hostname.endsWith('.cluster.local')
    || !isOfficialIlinkHost
  ) {
    throw new CloudError('SSRF_BLOCKED', 'WeChat iLink base URL must be an official HTTPS *.weixin.qq.com endpoint.', { status: 400 });
  }
  const cleanPath = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
  return `${url.origin}${cleanPath}`;
}

function ilinkBaseUrl(channel?: Pick<DecryptedChannel, 'config'>): string {
  return validateWechatIlinkBaseUrl(channel?.config.ilinkBaseUrl);
}

function ilinkHeaders(botToken: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    Authorization: `Bearer ${botToken}`,
    'X-WECHAT-UIN': randomWechatUinHeader(),
  };
}

export function renderQrSvg(content: string): string {
  const qr = qrcodeGenerator(0, 'M');
  qr.addData(content);
  qr.make();
  return qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
}

export async function startWechatIlinkQr(
  baseUrl = DEFAULT_ILINK_BASE_URL,
  fetchImpl: typeof fetch = fetch,
): Promise<{ qrcode: string; qrcodeUrl: string; qrcodeSvg: string }> {
  const base = validateWechatIlinkBaseUrl(baseUrl);
  const res = await fetchImpl(`${base}/ilink/bot/get_bot_qrcode?bot_type=3`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  const data = (await res.json().catch(() => ({}))) as {
    qrcode?: string;
    qrcode_img_content?: string;
    errmsg?: string;
  };
  if (!res.ok || !data.qrcode || !data.qrcode_img_content) {
    throw new Error(data.errmsg || `WeChat QR initialization failed (${res.status})`);
  }
  return {
    qrcode: data.qrcode,
    qrcodeUrl: data.qrcode_img_content,
    qrcodeSvg: renderQrSvg(data.qrcode_img_content),
  };
}

export type WechatIlinkQrPollResult = {
  status: 'wait' | 'scaned' | 'confirmed' | 'expired';
  botToken?: string;
  ilinkBotId?: string;
  ilinkUserId?: string;
  baseUrl?: string;
};

export async function pollWechatIlinkQr(
  qrcode: string,
  baseUrl = DEFAULT_ILINK_BASE_URL,
  fetchImpl: typeof fetch = fetch,
): Promise<WechatIlinkQrPollResult> {
  const base = validateWechatIlinkBaseUrl(baseUrl);
  const res = await fetchImpl(
    `${base}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
    {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'iLink-App-ClientVersion': '1',
      },
    },
  );
  if (!res.ok) {
    throw new Error(`WeChat QR status check failed (${res.status})`);
  }
  const data = (await res.json().catch(() => ({}))) as {
    status?: string;
    bot_token?: string;
    ilink_bot_id?: string;
    ilink_user_id?: string;
    baseurl?: string;
  };
  const status = data.status === 'scaned' || data.status === 'confirmed' || data.status === 'expired'
    ? data.status
    : 'wait';
  const validatedReturnedBaseUrl = data.baseurl ? validateWechatIlinkBaseUrl(data.baseurl) : undefined;
  return {
    status,
    ...(data.bot_token ? { botToken: data.bot_token } : {}),
    ...(data.ilink_bot_id ? { ilinkBotId: data.ilink_bot_id } : {}),
    ...(data.ilink_user_id ? { ilinkUserId: data.ilink_user_id } : {}),
    ...(validatedReturnedBaseUrl ? { baseUrl: validatedReturnedBaseUrl } : {}),
  };
}

async function getWecomAccessToken(channel: DecryptedChannel, fetchImpl: typeof fetch): Promise<string> {
  const corpId = channel.credentials.corpId?.trim();
  const corpSecret = channel.credentials.corpSecret?.trim();
  if (!corpId || !corpSecret) {
    throw new Error('WeCom Corp ID and Corp Secret are required.');
  }
  const key = `${corpId}:${channel.credentials.agentId ?? ''}`;
  const cached = wecomTokenCache.get(key);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  const res = await fetchImpl(
    `${WECOM_API_BASE}/cgi-bin/gettoken?corpid=${encodeURIComponent(corpId)}&corpsecret=${encodeURIComponent(corpSecret)}`,
  );
  const data = (await res.json().catch(() => ({}))) as {
    errcode?: number;
    errmsg?: string;
    access_token?: string;
    expires_in?: number;
  };
  if (!res.ok || data.errcode !== 0 || !data.access_token) {
    throw new Error(data.errmsg || `WeCom auth failed (${res.status})`);
  }
  const ttlMs = Math.max(120, Number(data.expires_in ?? 7200)) * 1000;
  wecomTokenCache.set(key, { token: data.access_token, expiresAt: Date.now() + ttlMs });
  return data.access_token;
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  const cdata = new RegExp(`<${tag}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>`, 'i').exec(xml);
  if (cdata) return cdata[1];
  const plain = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i').exec(xml);
  return plain ? plain[1] : undefined;
}

function extractIlinkMessageText(msg: Record<string, unknown>): string {
  if (typeof msg.text === 'string' && msg.text.trim()) return msg.text.trim();
  const items = msg.item_list;
  if (Array.isArray(items)) {
    const parts: string[] = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { type?: number; text_item?: { text?: string }; voice_item?: { text?: string } };
      if (rec.text_item?.text) parts.push(rec.text_item.text);
      else if (rec.voice_item?.text) parts.push(rec.voice_item.text);
    }
    return parts.join('\n').trim();
  }
  return '';
}

const CJK_CHAR_RE = /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/;
const WECHAT_MAX_TABLE_COLS = 3;
const WECHAT_MAX_TABLE_ROWS = 5;

function isChineseText(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

function startsWithEmoji(text: string): boolean {
  return /^\s*(?:\p{Extended_Pictographic}|\p{Emoji_Presentation})/u.test(text);
}

function wechatToneEmblem(tone?: OutboundChannelMessage['cardTone']): string | undefined {
  switch (tone) {
    case 'done':
      return '✨';
    case 'working':
      return '🌱';
    case 'approval':
      return '🤔';
    case 'error':
      return '⚠️';
    case 'info':
      return '💡';
    default:
      return undefined;
  }
}

function splitWechatTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isWechatTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitWechatTableRow(trimmed);
  return cells.length >= 2 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function formatWechatTableAsBullets(headerCells: string[], rows: string[][]): string {
  return rows
    .map((cells) => {
      const first = cells[0]?.trim() || '—';
      const rest: string[] = [];
      for (let i = 1; i < Math.max(headerCells.length, cells.length); i += 1) {
        const val = cells[i]?.trim();
        if (!val) continue;
        const label = headerCells[i]?.trim();
        rest.push(label ? `${label}: ${val}` : val);
      }
      return rest.length > 0 ? `• **${first}** — ${rest.join(' · ')}` : `• **${first}**`;
    })
    .join('\n');
}

function transformWechatTables(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.includes('|') && i + 1 < lines.length && isWechatTableSeparator(lines[i + 1]!)) {
      const headerCells = splitWechatTableRow(line);
      const sepLine = lines[i + 1]!;
      const dataLines: string[] = [];
      let j = i + 2;
      while (j < lines.length) {
        const candidate = lines[j]!;
        if (!candidate.trim() || !candidate.includes('|')) break;
        dataLines.push(candidate);
        j += 1;
      }

      if (dataLines.length > 0) {
        if (headerCells.length > WECHAT_MAX_TABLE_COLS || dataLines.length > WECHAT_MAX_TABLE_ROWS) {
          out.push(formatWechatTableAsBullets(headerCells, dataLines.map(splitWechatTableRow)));
        } else {
          out.push(line, sepLine, ...dataLines);
        }
        i = j;
        continue;
      }
    }
    out.push(line);
    i += 1;
  }

  return out.join('\n');
}

function stripUnsupportedCjkEmphasis(segment: string): string {
  // Bold-italic wrapping CJK -> keep content with bold removed or plain text (mirrors openclaw-weixin filter)
  let s = segment.replace(/\*\*\*([^*\n]+?)\*\*\*/g, (full, inner: string) =>
    CJK_CHAR_RE.test(inner) ? inner : full,
  );
  s = s.replace(/___([^_\n]+?)___/g, (full, inner: string) =>
    CJK_CHAR_RE.test(inner) ? inner : full,
  );
  // Single *italic* wrapping CJK (avoid touching **bold**)
  s = s.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, (full, inner: string) =>
    CJK_CHAR_RE.test(inner) ? inner : full,
  );
  // Single _italic_ wrapping CJK (avoid touching __bold__ or snake_case identifiers)
  s = s.replace(/(?<![\w_])_([^_\n]+?)_(?![\w_])/g, (full, inner: string) =>
    CJK_CHAR_RE.test(inner) ? inner : full,
  );
  return s;
}

function sanitizeWechatPlainChunk(chunk: string): string {
  const isZh = isChineseText(chunk);
  // 1. Convert wide or long GFM tables into clean mobile bullet lines.
  const tableSafe = transformWechatTables(chunk);
  // 2. Flatten H5/H6 headings to bold, matching openclaw-weixin.
  const headingSafe = tableSafe.replace(/^#{5,6}\s+(.+)$/gm, '**$1**');

  // Preserve inline code spans verbatim.
  const inlineParts = headingSafe.split(/(`[^`\n]+`)/g);
  return inlineParts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      // 3. Rewrite or strip broken image markdown (![alt](url)).
      let s = part.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_full, altRaw: string, urlRaw: string) => {
        const alt = altRaw.trim();
        const url = urlRaw.trim();
        const isLocal = url.includes('/motion-api/assets/')
          || url.includes('/cloud-api/assets/')
          || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(url);
        if (isLocal) return '';
        if (/^https?:\/\//i.test(url)) {
          return alt ? `🖼️ ${alt} — ${url}` : `🖼️ ${url}`;
        }
        return `🖼️ ${alt || 'Image'}`;
      });
      // 4. Flatten markdown links [label](https://...) into tappable mobile text.
      s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_full, labelRaw: string, urlRaw: string) => {
        const label = labelRaw.trim();
        const url = urlRaw.trim();
        if (!label || label === url) return url;
        return isZh || CJK_CHAR_RE.test(label) ? `${label}（${url}）` : `${label}: ${url}`;
      });
      // 5. Strip unsupported CJK italic / bold-italic markers while preserving **bold** & non-CJK italic.
      s = stripUnsupportedCjkEmphasis(s);
      return s;
    })
    .join('');
}

/**
 * Cleans Markdown for WeChat ClawBot / iLink mobile clients while keeping code fences,
 * inline code, **bold**, non-CJK italic, and compact tables intact.
 */
export function sanitizeWechatMarkdown(text: string): string {
  if (!text) return '';
  const parts = text.split(/(```[\s\S]*?```)/g);
  const cleaned = parts
    .map((part, idx) => (idx % 2 === 1 ? part : sanitizeWechatPlainChunk(part)))
    .join('');
  return cleaned
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Formats an outbound message into a polished, semantic WeChat message with zero clutter
 * for plain casual replies.
 */
export function formatWechatOutboundText(message: OutboundChannelMessage): string {
  const sanitizedBody = sanitizeWechatMarkdown(message.text);
  const hasMetadata = Boolean(
    message.title?.trim()
    || message.subtitle?.trim()
    || message.footer?.trim()
    || (message.links && message.links.length > 0)
    || (message.brandPortals && message.brandPortals.length > 0)
    || (message.actions && message.actions.length > 0),
  );
  if (!hasMetadata) {
    return sanitizedBody;
  }

  const isZh = isChineseText(`${message.title ?? ''} ${message.subtitle ?? ''} ${message.text} ${message.footer ?? ''}`);
  const sections: string[] = [];

  const headerLines: string[] = [];
  const rawTitle = message.title?.trim();
  if (rawTitle) {
    const emblem = wechatToneEmblem(message.cardTone);
    const titleWithEmblem = emblem && !startsWithEmoji(rawTitle) ? `${emblem} ${rawTitle}` : rawTitle;
    const statusLabel = message.statusLabel?.trim();
    const withStatus = statusLabel && !rawTitle.includes(statusLabel)
      ? `${titleWithEmblem} · ${statusLabel}`
      : titleWithEmblem;
    headerLines.push(withStatus);
  }
  if (message.subtitle?.trim()) {
    headerLines.push(message.subtitle.trim());
  }
  if (headerLines.length > 0) {
    sections.push(headerLines.join('\n'));
  }

  if (sanitizedBody) {
    sections.push(sanitizedBody);
  }

  const safeLinks = (message.links ?? [])
    .filter((link) => /^https?:\/\//i.test(link.url) && !sanitizedBody.includes(link.url));
  if (safeLinks.length > 0) {
    const heading = isZh ? '🔗 相关链接' : '🔗 Links';
    const items = safeLinks.map((link) => `• ${link.label}: ${link.url}`);
    sections.push([heading, ...items].join('\n'));
  }

  if (message.actions && message.actions.length > 0) {
    const kinds = new Set(message.actions.map((a) => a.kind));
    const lowerBody = sanitizedBody.toLowerCase();
    if (kinds.has('approve') && kinds.has('reject')) {
      if (!lowerBody.includes('/approve') && !lowerBody.includes('/reject')) {
        sections.push(
          isZh
            ? '👉 回复 /approve 确认继续，或 /reject 取消'
            : '👉 Reply /approve to continue, or /reject to cancel',
        );
      }
    } else if (kinds.has('deploy') && !lowerBody.includes('/deploy')) {
      sections.push(
        isZh
          ? '🚀 回复 /deploy 一键发布公开链接'
          : '🚀 Reply /deploy to publish a live share link',
      );
    }
  }

  if (message.footer?.trim()) {
    sections.push(`💬 ${sanitizeWechatMarkdown(message.footer.trim())}`);
  }

  if (message.brandPortals && message.brandPortals.length > 0) {
    const shownUrls = new Set(safeLinks.map((l) => l.url));
    const uniquePortals = message.brandPortals.filter((portal) => {
      if (!/^https?:\/\//i.test(portal.url)) return false;
      if (sanitizedBody.includes(portal.url) || shownUrls.has(portal.url)) return false;
      shownUrls.add(portal.url);
      return true;
    });
    const isCanonicalBrandUrl = (url: string) =>
      /^https:\/\/(?:apps\.open-design\.ai|open-design\.ai|github\.com\/nexu-io\/|discord\.com\/)/i.test(url);
    const preferred = [
      ...uniquePortals.filter((p) => isCanonicalBrandUrl(p.url)),
      ...uniquePortals.filter((p) => !isCanonicalBrandUrl(p.url) && p.url.startsWith('https://')),
      ...uniquePortals.filter((p) => !p.url.startsWith('https://')),
    ].slice(0, 3);
    if (preferred.length > 0) {
      const heading = isZh
        ? `🌐 ${OPENDESIGN_BRAND.name} · ${OPENDESIGN_BRAND.slogan} · ${OPENDESIGN_BRAND.taglineZh}`
        : `🌐 ${OPENDESIGN_BRAND.name} · ${OPENDESIGN_BRAND.slogan} · ${OPENDESIGN_BRAND.taglineEn}`;
      sections.push([heading, ...preferred.map((p) => `• ${p.label}: ${p.url}`)].join('\n'));
    } else {
      sections.push(`🌐 ${OPENDESIGN_BRAND.name} · ${OPENDESIGN_BRAND.slogan} · ${OPENDESIGN_BRAND.websiteUrl}`);
    }
  }

  return sections.join('\n\n').trim();
}

export const wechatAdapter: ChannelAdapter = {
  platform: 'wechat',

  async testConnection(channel: DecryptedChannel, fetchImpl: typeof fetch = fetch): Promise<ChannelTestResult> {
    if (channel.config.wechatMode === 'wecom') {
      try {
        await getWecomAccessToken(channel, fetchImpl);
        const botIdentity: ChannelBotIdentity = {
          botId: channel.credentials.agentId || channel.credentials.corpId,
          botName: channel.name,
        };
        return { ok: true, botIdentity, message: 'WeCom credentials verified.' };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : 'WeCom connection failed.' };
      }
    }

    const botToken = channel.credentials.ilinkBotToken?.trim();
    if (!botToken) {
      return { ok: false, error: 'Scan the WeChat QR code to link your account first.' };
    }
    const base = ilinkBaseUrl(channel);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetchImpl(`${base}/ilink/bot/getupdates`, {
        method: 'POST',
        headers: ilinkHeaders(botToken),
        body: JSON.stringify({ get_updates_buf: '', base_info: ilinkBaseInfo() }),
        signal: controller.signal,
      });
      await parseIlinkResponse(res, 'getupdates');
      return {
        ok: true,
        botIdentity: {
          botId: channel.credentials.ilinkBotId,
          botName: channel.name || 'WeChat Bot',
        },
        message: 'WeChat iLink receive endpoint is active (client delivery requires a live reply test).',
      };
    } catch (error) {
      // Long-poll timing out at 5s means the endpoint accepted our authenticated request.
      if (error instanceof Error && error.name === 'AbortError') {
        return {
          ok: true,
          botIdentity: {
            botId: channel.credentials.ilinkBotId,
            botName: channel.name || 'WeChat Bot',
          },
          message: 'WeChat iLink receive endpoint is reachable (long-poll active; client delivery requires a live reply test).',
        };
      }
      return { ok: false, error: error instanceof Error ? error.message : 'WeChat connection failed.' };
    } finally {
      clearTimeout(timer);
    }
  },

  async handleWebhook(
    channel: DecryptedChannel,
    req: WebhookHttpInput,
    callbacks: AdapterInboundCallbacks,
  ): Promise<WebhookHttpOutput> {
    if (channel.config.wechatMode !== 'wecom') {
      return { status: 400, body: JSON.stringify({ error: 'Personal WeChat uses iLink polling, not webhooks.' }) };
    }
    const token = channel.credentials.wecomToken?.trim() ?? '';
    const aesKey = channel.credentials.encodingAesKey?.trim() ?? '';
    if (!token || !aesKey) {
      return { status: 401, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'WeCom webhook verification credentials are not configured.' }) };
    }
    const msgSignature = req.query.msg_signature ?? '';
    const timestamp = req.query.timestamp ?? '';
    const nonce = req.query.nonce ?? '';

    if (req.method.toUpperCase() === 'GET') {
      const echostr = req.query.echostr ?? '';
      if (!verifyWecomSignature(token, timestamp, nonce, echostr, msgSignature)) {
        return { status: 401, body: 'Invalid signature' };
      }
      try {
        const decrypted = decryptWecomPayload(aesKey, echostr);
        return { status: 200, headers: { 'Content-Type': 'text/plain' }, body: decrypted.message };
      } catch {
        return { status: 400, body: 'Failed to decrypt echostr' };
      }
    }

    const encrypt = extractXmlTag(req.rawBody, 'Encrypt') ?? (() => {
      try {
        const parsed = JSON.parse(req.rawBody) as { encrypt?: string };
        return typeof parsed.encrypt === 'string' ? parsed.encrypt : undefined;
      } catch {
        return undefined;
      }
    })();
    if (!encrypt || !verifyWecomSignature(token, timestamp, nonce, encrypt, msgSignature)) {
      return { status: 401, body: 'Invalid WeCom callback signature' };
    }

    try {
      const decrypted = decryptWecomPayload(aesKey, encrypt);
      const fromUser = extractXmlTag(decrypted.message, 'FromUserName') ?? 'unknown';
      const content = extractXmlTag(decrypted.message, 'Content')?.trim() ?? '';
      const msgId = extractXmlTag(decrypted.message, 'MsgId') ?? String(Date.now());
      if (content) {
        const inbound: InboundChannelEvent = {
          channelId: channel.id,
          platform: 'wechat',
          eventId: msgId,
          chatId: fromUser,
          threadKey: fromUser,
          messageId: msgId,
          senderId: fromUser,
          chatType: 'dm',
          isMentioned: true,
          text: content,
        };
        void callbacks.onInbound(inbound).catch(() => {});
      }
      return { status: 200, body: 'success' };
    } catch {
      return { status: 400, body: 'Failed to parse WeCom message' };
    }
  },

  async startTransport(
    channel: DecryptedChannel,
    callbacks: AdapterInboundCallbacks,
    options?: AdapterRuntimeOptions,
  ): Promise<ActiveChannelTransport> {
    if (channel.config.wechatMode === 'wecom') {
      await callbacks.onStatus?.('connected', null);
      return { async stop() {} };
    }
    const fetchImpl = options?.fetchImpl ?? fetch;
    const botToken = channel.credentials.ilinkBotToken?.trim();
    if (!botToken) {
      throw new Error('WeChat iLink Bot Token is required. Scan the QR code to connect.');
    }
    const base = ilinkBaseUrl(channel);
    const accountScope = ilinkAccountScope(channel);
    let stopped = false;
    let cursor = '';
    let backoffMs = 1500;
    const abortController = new AbortController();
    const onParentAbort = () => {
      stopped = true;
      clearIlinkContextTokens(accountScope);
      abortController.abort();
    };
    options?.signal?.addEventListener('abort', onParentAbort, { once: true });

    const loop = async () => {
      let connected = true;
      let longpollTimeoutMs = 35_000;
      await callbacks.onStatus?.('connected', null, {
        botId: channel.credentials.ilinkBotId,
        botName: channel.name || 'WeChat Bot',
      });
      while (!stopped && !abortController.signal.aborted) {
        const pollController = new AbortController();
        const onTransportAbort = () => pollController.abort();
        abortController.signal.addEventListener('abort', onTransportAbort, { once: true });
        let timedOut = false;
        const pollTimer = setTimeout(() => {
          timedOut = true;
          pollController.abort();
        }, Math.max(40_000, longpollTimeoutMs + 10_000));
        if (typeof (pollTimer as unknown as { unref?: () => void }).unref === 'function') {
          (pollTimer as unknown as { unref: () => void }).unref();
        }
        try {
          const res = await fetchImpl(`${base}/ilink/bot/getupdates`, {
            method: 'POST',
            headers: ilinkHeaders(botToken),
            body: JSON.stringify({ get_updates_buf: cursor, base_info: ilinkBaseInfo() }),
            signal: pollController.signal,
          });
          const data = await parseIlinkResponse(res, 'getupdates');
          if (typeof data.longpolling_timeout_ms === 'number' && Number.isFinite(data.longpolling_timeout_ms)) {
            longpollTimeoutMs = Math.min(90_000, Math.max(5_000, Math.floor(data.longpolling_timeout_ms)));
          }
          if (typeof data.get_updates_buf === 'string' && data.get_updates_buf.length > 0) {
            cursor = data.get_updates_buf;
          }
          backoffMs = 1500;
          if (!connected) {
            connected = true;
            await callbacks.onStatus?.('connected', null);
          }
          const msgs = Array.isArray(data.msgs) ? data.msgs : [];
          for (const msg of msgs) {
            if (typeof msg.message_type === 'number' && msg.message_type !== 1) continue;
            const fromUser = typeof msg.from_user_id === 'string' ? msg.from_user_id : '';
            if (channel.credentials.ilinkBotId && fromUser === channel.credentials.ilinkBotId) continue;
            const contextToken = typeof msg.context_token === 'string' && msg.context_token.trim()
              ? msg.context_token.trim()
              : undefined;
            const rawMsgId = typeof msg.message_id === 'string' && msg.message_id.trim()
              ? msg.message_id.trim()
              : typeof msg.message_id === 'number' && Number.isFinite(msg.message_id)
                ? String(msg.message_id)
                : undefined;
            const msgId = rawMsgId ?? String(msg.seq ?? `${fromUser}:${msg.create_time_ms ?? Date.now()}`);
            const text = extractIlinkMessageText(msg);
            if (!fromUser || !text) continue;
            if (contextToken) {
              cacheIlinkContextToken(accountScope, fromUser, contextToken);
            }
            const inbound: InboundChannelEvent = {
              channelId: channel.id,
              platform: 'wechat',
              eventId: msgId,
              chatId: fromUser,
              threadKey: fromUser,
              messageId: msgId,
              senderId: fromUser,
              chatType: 'dm',
              isMentioned: true,
              text,
              ...(contextToken ? {
                contextMeta: {
                  contextToken,
                  contextPeerId: fromUser,
                  contextAccountScope: accountScope,
                },
              } : {}),
            };
            void callbacks.onInbound(inbound).catch(() => {});
          }
        } catch (error) {
          if (stopped || abortController.signal.aborted) break;
          if (timedOut) continue;
          connected = false;
          if (error instanceof WechatIlinkSessionExpiredError) {
            clearIlinkContextTokens(accountScope);
            await callbacks.onStatus?.('error', error.message);
            return;
          }
          await callbacks.onStatus?.('error', error instanceof Error ? error.message : 'WeChat polling error');
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          backoffMs = Math.min(30_000, backoffMs * 2);
        } finally {
          clearTimeout(pollTimer);
          abortController.signal.removeEventListener('abort', onTransportAbort);
        }
      }
    };

    void loop();
    return {
      async stop() {
        stopped = true;
        clearIlinkContextTokens(accountScope);
        options?.signal?.removeEventListener('abort', onParentAbort);
        abortController.abort();
      },
    };
  },

  async sendMessage(
    channel: DecryptedChannel,
    message: OutboundChannelMessage,
    fetchImpl: typeof fetch = fetch,
  ): Promise<{ messageId?: string; deliveryStage?: 'provider_accepted' | 'sent' }> {
    const formatted = formatWechatOutboundText(message);
    const chunks = chunkChannelText(formatted, 2000);
    if (chunks.length === 0) return {};

    if (channel.config.wechatMode === 'wecom') {
      const token = await getWecomAccessToken(channel, fetchImpl);
      const agentId = Number.parseInt(channel.credentials.agentId ?? '0', 10);
      for (const chunk of chunks) {
        const res = await fetchImpl(
          `${WECOM_API_BASE}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              touser: message.chatId,
              msgtype: 'text',
              agentid: agentId,
              text: { content: chunk },
            }),
          },
        );
        const data = (await res.json().catch(() => ({}))) as { errcode?: number; errmsg?: string };
        if (!res.ok || data.errcode !== 0) {
          throw new Error(data.errmsg || `WeCom send failed (${res.status})`);
        }
      }
      return {};
    }

    const botToken = channel.credentials.ilinkBotToken?.trim();
    if (!botToken) throw new Error('WeChat iLink Bot Token is required.');
    const toUserId = message.chatId.trim();
    if (!toUserId) throw new Error('WeChat iLink recipient chatId is required.');
    const accountScope = ilinkAccountScope(channel);
    const metaPeerId = typeof message.contextMeta?.contextPeerId === 'string'
      ? message.contextMeta.contextPeerId.trim()
      : '';
    if (metaPeerId && metaPeerId !== toUserId) {
      throw new Error('WeChat iLink context_token peer mismatch: refusing cross-conversation send.');
    }
    const metaAccountScope = typeof message.contextMeta?.contextAccountScope === 'string'
      ? message.contextMeta.contextAccountScope.trim()
      : '';
    if (metaAccountScope && metaAccountScope !== accountScope) {
      throw new Error('WeChat iLink context_token account mismatch: refusing cross-account send.');
    }
    const explicitContextToken = typeof message.contextMeta?.contextToken === 'string'
      ? message.contextMeta.contextToken.trim()
      : '';
    // Strictly scoped to (accountScope, toUserId) with no global or cross-session fallback.
    const contextToken = explicitContextToken || getCachedIlinkContextToken(accountScope, toUserId) || '';
    if (!contextToken) {
      throw new Error('WeChat iLink reply requires a valid context_token for this peer conversation.');
    }
    const base = ilinkBaseUrl(channel);
    let lastId: string | undefined;
    for (const chunk of chunks) {
      const clientId = `om_${randomBytes(8).toString('hex')}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ILINK_SEND_TIMEOUT_MS);
      if (typeof (timer as unknown as { unref?: () => void }).unref === 'function') {
        (timer as unknown as { unref: () => void }).unref();
      }
      try {
        const res = await fetchImpl(`${base}/ilink/bot/sendmessage`, {
          method: 'POST',
          headers: ilinkHeaders(botToken),
          body: JSON.stringify(buildWechatIlinkSendPayload({
            toUserId,
            clientId,
            contextToken,
            text: chunk,
          })),
          signal: controller.signal,
        });
        const resp = await parseIlinkResponse(res, 'sendmessage');
        const serverId = typeof resp.message_id === 'string' && resp.message_id.trim()
          ? resp.message_id.trim()
          : typeof resp.message_id === 'number' && Number.isFinite(resp.message_id)
            ? String(resp.message_id)
            : undefined;
        lastId = serverId ?? clientId;
      } catch (error) {
        if (error instanceof WechatIlinkSessionExpiredError) {
          clearIlinkContextTokens(accountScope);
        } else if (error instanceof WechatIlinkApiError && (error.ret === -2 || error.errcode === -2)) {
          deleteIlinkContextToken(accountScope, toUserId);
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    }
    // HTTP 200 with ret=0 / empty object confirms provider API acceptance only, not WeChat client display.
    return { messageId: lastId, deliveryStage: 'provider_accepted' };
  },

  async sendTyping(
    channel: DecryptedChannel,
    target: { chatId: string; threadId?: string; contextMeta?: Record<string, unknown> },
    fetchImpl: typeof fetch = fetch,
  ): Promise<void> {
    if (channel.config.wechatMode === 'wecom') return;
    const botToken = channel.credentials.ilinkBotToken?.trim();
    const toUserId = target.chatId.trim();
    if (!botToken || !toUserId) return;

    const accountScope = ilinkAccountScope(channel);
    const metaPeerId = typeof target.contextMeta?.contextPeerId === 'string'
      ? target.contextMeta.contextPeerId.trim()
      : '';
    if (metaPeerId && metaPeerId !== toUserId) return;
    const metaAccountScope = typeof target.contextMeta?.contextAccountScope === 'string'
      ? target.contextMeta.contextAccountScope.trim()
      : '';
    if (metaAccountScope && metaAccountScope !== accountScope) return;

    const explicitContextToken = typeof target.contextMeta?.contextToken === 'string'
      ? target.contextMeta.contextToken.trim()
      : '';
    const contextToken = explicitContextToken || getCachedIlinkContextToken(accountScope, toUserId) || '';
    if (!contextToken) return;

    const base = ilinkBaseUrl(channel);
    const postWithTimeout = async (endpoint: string, body: Record<string, unknown>) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), ILINK_TYPING_TIMEOUT_MS);
      if (typeof (timer as unknown as { unref?: () => void }).unref === 'function') {
        (timer as unknown as { unref: () => void }).unref();
      }
      try {
        const res = await fetchImpl(`${base}${endpoint}`, {
          method: 'POST',
          headers: ilinkHeaders(botToken),
          body: JSON.stringify({ ...body, base_info: ilinkBaseInfo() }),
          signal: controller.signal,
        });
        return await parseIlinkResponse(res, endpoint.split('/').pop() || 'typing');
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      let ticket = getCachedIlinkTypingTicket(accountScope, toUserId);
      if (!ticket) {
        const cfg = await postWithTimeout('/ilink/bot/getconfig', {
          ilink_user_id: toUserId,
          context_token: contextToken,
        });
        if (typeof cfg.typing_ticket === 'string' && cfg.typing_ticket.trim()) {
          ticket = cfg.typing_ticket.trim();
          cacheIlinkTypingTicket(accountScope, toUserId, ticket);
        }
      }
      if (!ticket) return;
      await postWithTimeout('/ilink/bot/sendtyping', {
        ilink_user_id: toUserId,
        typing_ticket: ticket,
        status: 1,
      });
    } catch (error) {
      if (error instanceof WechatIlinkSessionExpiredError) {
        clearIlinkContextTokens(accountScope);
      } else if (error instanceof WechatIlinkApiError && (error.ret === -2 || error.errcode === -2)) {
        deleteIlinkContextToken(accountScope, toUserId);
      }
      // Best-effort typing indicator must never disrupt reply delivery.
    }
  },
};
