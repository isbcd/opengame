import { chunkChannelText, type ChannelBotIdentity, type ChannelTestResult } from '../../../shared/channels.ts';
import {
  decodePbbp2Frame,
  encodePbbp2Frame,
  getPbbp2Header,
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
} from '../codecs/feishu-pbbp2.ts';
import { OPENDESIGN_BRAND } from '../brand.ts';
import { decryptFeishuPayload, timingSafeEqualString, verifyFeishuSignature } from '../crypto.ts';
import type {
  ActiveChannelTransport,
  AdapterInboundCallbacks,
  AdapterRuntimeOptions,
  ChannelAdapter,
  ChannelReactionEmoji,
  ChannelReactionHandle,
  DecryptedChannel,
  InboundChannelEvent,
  OutboundChannelMessage,
  WebhookHttpInput,
  WebhookHttpOutput,
} from '../types.ts';

type CachedToken = { token: string; expiresAt: number };
const tokenCache = new Map<string, CachedToken>();

export function feishuBaseUrl(domain?: 'feishu' | 'lark'): string {
  return domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
}

export function clearFeishuTokenCache(): void {
  tokenCache.clear();
}

export function stripFeishuMentions(text: string): string {
  return text
    .replace(/@_user_\d+/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .trim();
}

export async function getFeishuTenantToken(
  channel: DecryptedChannel,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const appId = channel.credentials.appId?.trim();
  const appSecret = channel.credentials.appSecret?.trim();
  if (!appId || !appSecret) {
    throw new Error('Feishu App ID and App Secret are required.');
  }
  const base = feishuBaseUrl(channel.config.domain);
  const cacheKey = `${base}:${appId}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return cached.token;
  }
  const res = await fetchImpl(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    code?: number;
    msg?: string;
    tenant_access_token?: string;
    expire?: number;
  };
  if (!res.ok || data.code !== 0 || !data.tenant_access_token) {
    throw new Error(data.msg || `Feishu auth failed (${res.status})`);
  }
  const ttlMs = Math.max(120, Number(data.expire ?? 7200)) * 1000;
  if (tokenCache.size >= 256) {
    const firstKey = tokenCache.keys().next().value;
    if (firstKey) tokenCache.delete(firstKey);
  }
  tokenCache.set(cacheKey, {
    token: data.tenant_access_token,
    expiresAt: Date.now() + ttlMs,
  });
  return data.tenant_access_token;
}

function parseFeishuContentText(messageType: string | undefined, contentRaw: string | undefined): string {
  if (!contentRaw) return '';
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(contentRaw) as Record<string, unknown>;
  } catch {
    return contentRaw.trim();
  }
  if (messageType === 'text' && typeof parsed.text === 'string') {
    return stripFeishuMentions(parsed.text);
  }
  if (messageType === 'post') {
    const localeBody = (parsed.zh_cn ?? parsed.en_us ?? parsed) as { title?: string; content?: unknown[][] };
    const lines: string[] = [];
    if (typeof localeBody.title === 'string' && localeBody.title.trim()) {
      lines.push(localeBody.title.trim());
    }
    if (Array.isArray(localeBody.content)) {
      for (const row of localeBody.content) {
        if (!Array.isArray(row)) continue;
        const rowText = row
          .map((item) => {
            if (!item || typeof item !== 'object') return '';
            const rec = item as { tag?: string; text?: string };
            return typeof rec.text === 'string' ? rec.text : '';
          })
          .join('');
        if (rowText.trim()) lines.push(rowText.trim());
      }
    }
    return stripFeishuMentions(lines.join('\n'));
  }
  return '';
}

function parseFeishuEventPayload(
  channel: DecryptedChannel,
  payload: Record<string, unknown>,
  botOpenId?: string,
): InboundChannelEvent | null {
  const header = payload.header as { event_id?: string; event_type?: string } | undefined;
  const event = payload.event as Record<string, unknown> | undefined;
  if (!header || !event) return null;

  if (header.event_type === 'card.action.trigger') {
    const action = event.action as { value?: Record<string, unknown> } | undefined;
    const val = action?.value ?? {};
    const operator = event.operator as { open_id?: string } | undefined;
    const context = event.context as { open_chat_id?: string; open_message_id?: string } | undefined;
    const chatId = String(context?.open_chat_id ?? val.chatId ?? '');
    if (!chatId) return null;
    const kind = val.kind === 'approve' || val.kind === 'reject' || val.kind === 'deploy' ? val.kind : undefined;
    return {
      channelId: channel.id,
      platform: 'feishu',
      eventId: String(header.event_id ?? `${Date.now()}`),
      chatId,
      threadKey: chatId,
      messageId: context?.open_message_id,
      senderId: String(operator?.open_id ?? 'unknown'),
      chatType: 'dm',
      isMentioned: true,
      text: kind === 'approve' ? '/approve' : kind === 'reject' ? '/reject' : kind === 'deploy' ? '/deploy' : '',
      ...(kind ? { interactionAction: { kind, targetId: typeof val.targetId === 'string' ? val.targetId : undefined } } : {}),
    };
  }

  if (header.event_type !== 'im.message.receive_v1') return null;

  const sender = event.sender as {
    sender_type?: string;
    sender_id?: { open_id?: string; user_id?: string; union_id?: string };
  } | undefined;
  if (sender?.sender_type === 'app') return null;

  const message = event.message as {
    message_id?: string;
    root_id?: string;
    parent_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
    mentions?: Array<{ key?: string; name?: string; id?: { open_id?: string } }>;
  } | undefined;
  if (!message?.chat_id || !message.message_id) return null;

  const text = parseFeishuContentText(message.message_type, message.content);
  if (!text) return null;

  const chatType: 'dm' | 'group' = message.chat_type === 'p2p' ? 'dm' : 'group';
  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  const isMentioned = chatType === 'dm'
    || (botOpenId
      ? mentions.some((m) => m.id?.open_id === botOpenId)
      : mentions.length > 0);
  const threadId = message.root_id || message.parent_id || undefined;
  const senderId = sender?.sender_id?.open_id || sender?.sender_id?.user_id || sender?.sender_id?.union_id || 'unknown';

  return {
    channelId: channel.id,
    platform: 'feishu',
    eventId: header.event_id || message.message_id,
    chatId: message.chat_id,
    threadKey: threadId ? `${message.chat_id}:${threadId}` : message.chat_id,
    threadId,
    messageId: message.message_id,
    senderId,
    chatType,
    isMentioned,
    text,
  };
}

type UploadedFeishuImage = { imageKey: string; alt: string };

const FEISHU_MAX_MARKDOWN_TABLES = 2;
const FEISHU_MAX_TABLE_DATA_ROWS = 5;

function isChineseText(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isMarkdownTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitMarkdownTableRow(trimmed);
  return cells.length >= 2 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function formatTableAsBullets(headerCells: string[], rows: string[][]): string {
  return rows
    .map((cells) => {
      const first = cells[0]?.trim() || '—';
      const rest: string[] = [];
      for (let i = 1; i < Math.max(headerCells.length, cells.length); i += 1) {
        const value = cells[i]?.trim();
        if (!value) continue;
        const label = headerCells[i]?.trim();
        rest.push(label ? `${label}: ${value}` : value);
      }
      return rest.length > 0 ? `• **${first}** — ${rest.join(' · ')}` : `• **${first}**`;
    })
    .join('\n');
}

function enforceFeishuTableLimits(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let inFence = false;
  let keptTables = 0;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      i += 1;
      continue;
    }

    if (
      !inFence
      && line.includes('|')
      && i + 1 < lines.length
      && isMarkdownTableSeparator(lines[i + 1]!)
    ) {
      const headerCells = splitMarkdownTableRow(line);
      const sepLine = lines[i + 1]!;
      const dataLines: string[] = [];
      let j = i + 2;
      while (j < lines.length) {
        const candidate = lines[j]!;
        if (/^\s*```/.test(candidate) || !candidate.trim() || !candidate.includes('|')) break;
        dataLines.push(candidate);
        j += 1;
      }

      if (dataLines.length > 0) {
        if (keptTables < FEISHU_MAX_MARKDOWN_TABLES && dataLines.length <= FEISHU_MAX_TABLE_DATA_ROWS) {
          keptTables += 1;
          out.push(line, sepLine, ...dataLines);
        } else {
          const rows = dataLines.map((rowLine) => splitMarkdownTableRow(rowLine));
          out.push(formatTableAsBullets(headerCells, rows));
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

function rewriteMarkdownImagesOutsideFences(
  text: string,
  opts?: { hasUploadedImages?: boolean },
): string {
  const parts = (text || '').split(/(```[\s\S]*?```)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (full, altRaw: string, urlRaw: string) => {
        const url = urlRaw.trim();
        const alt = altRaw.trim();
        if (url.startsWith('img_')) {
          return full;
        }
        const isLocalAsset = url.includes('/motion-api/assets/')
          || url.includes('/cloud-api/assets/')
          || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(url);
        if (opts?.hasUploadedImages && isLocalAsset) {
          return '';
        }
        if (/^https?:\/\//i.test(url)) {
          return `[🖼️ ${alt || '查看图片'}](${url})`;
        }
        return `🖼️ ${alt || 'Image'}`;
      });
    })
    .join('');
}

/**
 * Rewrites Markdown image syntax and enforces Feishu Card 2.0 table limits before placing
 * content into an interactive card, preventing ErrCode 11310 and ErrCode 230099.
 */
export function sanitizeFeishuCardMarkdown(
  text: string,
  opts?: { hasUploadedImages?: boolean },
): string {
  const imageSafe = rewriteMarkdownImagesOutsideFences(text, opts);
  const tableSafe = enforceFeishuTableLimits(imageSafe);
  return tableSafe.replace(/\n{3,}/g, '\n\n').trim();
}

function hasRichFeishuMarkdown(text: string): boolean {
  const raw = (text || '').trim();
  if (!raw) return false;
  if (/```[\s\S]*?```/.test(raw)) return true;
  const lines = raw.split('\n');
  let listLines = 0;
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^#{1,4}\s+\S/.test(line.trim())) return true;
    if (/^>\s+\S/.test(line.trim())) return true;
    if (line.includes('|') && i + 1 < lines.length && isMarkdownTableSeparator(lines[i + 1]!)) {
      return true;
    }
    if (/^(?:[-*•]|\d+\.)\s+\S/.test(line.trim())) {
      listLines += 1;
      if (listLines >= 3) return true;
    }
  }
  return false;
}

export function shouldUseFeishuCard(
  message: OutboundChannelMessage,
  uploadedImageCount = 0,
): boolean {
  const hasSafeLinks = Boolean(message.links?.some((link) => /^https?:\/\//i.test(link.url)));
  const hasSafePortals = Boolean(message.brandPortals?.some((link) => /^https?:\/\//i.test(link.url)));
  return Boolean(
    message.forceCard
    || message.title
    || message.subtitle
    || message.footer
    || uploadedImageCount > 0
    || hasSafeLinks
    || hasSafePortals
    || (message.actions && message.actions.length > 0)
    || hasRichFeishuMarkdown(message.text),
  );
}

function feishuHeaderTemplate(tone?: OutboundChannelMessage['cardTone']): string {
  switch (tone) {
    case 'working':
      return 'wathet';
    case 'done':
      return 'green';
    case 'error':
      return 'red';
    case 'approval':
      return 'orange';
    default:
      return 'indigo';
  }
}

function feishuStatusTag(
  tone: OutboundChannelMessage['cardTone'],
  statusLabel: string | undefined,
  isZh: boolean,
): { text: string; color: string } | null {
  const custom = statusLabel?.trim();
  const color = tone === 'working'
    ? 'wathet'
    : tone === 'done'
      ? 'green'
      : tone === 'approval'
        ? 'orange'
        : tone === 'error'
          ? 'red'
          : 'blue';
  if (custom) {
    return { text: custom.slice(0, 20), color };
  }
  switch (tone) {
    case 'working':
      return { text: isZh ? '处理中' : 'Working', color: 'wathet' };
    case 'done':
      return { text: isZh ? '已完成' : 'Done', color: 'green' };
    case 'approval':
      return { text: isZh ? '待确认' : 'Confirm', color: 'orange' };
    case 'error':
      return { text: isZh ? '需处理' : 'Attention', color: 'red' };
    case 'info':
      return { text: isZh ? '指南' : 'Info', color: 'blue' };
    default:
      return null;
  }
}

function feishuDefaultTitle(
  tone: OutboundChannelMessage['cardTone'],
  isZh: boolean,
): string {
  switch (tone) {
    case 'working':
      return isZh ? `${OPENDESIGN_BRAND.name} · 处理中` : `${OPENDESIGN_BRAND.name} · Working`;
    case 'approval':
      return isZh ? `${OPENDESIGN_BRAND.name} · 需要确认` : `${OPENDESIGN_BRAND.name} · Needs confirmation`;
    case 'error':
      return isZh ? `${OPENDESIGN_BRAND.name} · 处理遇到问题` : `${OPENDESIGN_BRAND.name} · Something went wrong`;
    default:
      return OPENDESIGN_BRAND.name;
  }
}

function resolveFeishuFileType(filename: string, mimeType: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  const mime = (mimeType || '').toLowerCase();
  if (ext === 'mp4' || mime.startsWith('video/mp4')) return 'mp4';
  if (ext === 'opus' || mime.includes('opus')) return 'opus';
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (ext === 'doc' || ext === 'docx' || mime.includes('word')) return 'doc';
  if (ext === 'xls' || ext === 'xlsx' || mime.includes('spreadsheet') || mime.includes('excel')) return 'xls';
  if (ext === 'ppt' || ext === 'pptx' || mime.includes('presentation') || mime.includes('powerpoint')) return 'ppt';
  return 'stream';
}

export function buildFeishuCardPayload(
  message: OutboundChannelMessage,
  uploadedImages: readonly UploadedFeishuImage[] = [],
): Record<string, unknown> {
  const sanitizedText = sanitizeFeishuCardMarkdown(message.text, {
    hasUploadedImages: uploadedImages.length > 0,
  });
  const isZh = isChineseText(`${message.title ?? ''} ${message.subtitle ?? ''} ${message.text}`);
  const hasExplicitTitle = Boolean(message.title?.trim());
  const resolvedTitle = message.title?.trim() || feishuDefaultTitle(message.cardTone, isZh);
  const resolvedSubtitle = message.subtitle?.trim()
    || (!hasExplicitTitle
      ? `${OPENDESIGN_BRAND.slogan} · ${isZh ? OPENDESIGN_BRAND.taglineZh : OPENDESIGN_BRAND.taglineEn}`
      : undefined);
  const tag = feishuStatusTag(message.cardTone, message.statusLabel, isZh)
    ?? (!hasExplicitTitle ? { text: OPENDESIGN_BRAND.name, color: 'blue' } : null);

  const elements: Array<Record<string, unknown>> = [
    { tag: 'markdown', content: sanitizedText || ' ' },
  ];

  for (const img of uploadedImages) {
    elements.push({
      tag: 'img',
      img_key: img.imageKey,
      alt: { tag: 'plain_text', content: (img.alt || 'Image').slice(0, 60) },
      mode: 'fit_horizontal',
      preview: true,
    });
  }

  const actions = (message.actions ?? []).slice(0, 3);
  const safeLinks = (message.links ?? []).filter((link) => /^https?:\/\//i.test(link.url)).slice(0, 4);

  if (actions.length > 0 || safeLinks.length > 0) {
    elements.push({ tag: 'hr' });
  }

  if (actions.length > 0) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: actions.map((act) => ({
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: act.label.slice(0, 30) },
            type: act.kind === 'approve' || act.kind === 'deploy' ? 'primary' : 'danger',
            behaviors: [
              {
                type: 'callback',
                value: { kind: act.kind, targetId: act.id, chatId: message.chatId },
              },
            ],
          },
        ],
      })),
    });
  }

  if (safeLinks.length > 0) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'none',
      horizontal_spacing: '8px',
      columns: safeLinks.map((link, idx) => ({
        tag: 'column',
        width: 'auto',
        vertical_align: 'center',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: link.label.slice(0, 40) },
            type:
              idx === 0
              && actions.length === 0
              && (message.cardTone === 'done' || message.cardTone === 'approval')
                ? 'primary'
                : 'default',
            behaviors: [
              {
                type: 'open_url',
                default_url: link.url,
                pc_url: link.url,
                ios_url: link.url,
                android_url: link.url,
              },
            ],
          },
        ],
      })),
    });
  }

  const footerLines: string[] = [];
  const footer = message.footer?.trim();
  if (footer) {
    footerLines.push(`<font color='grey'>${footer.slice(0, 220)}</font>`);
  }
  const safePortals = (message.brandPortals ?? [])
    .filter((portal) => /^https?:\/\//i.test(portal.url))
    .slice(0, 6);
  if (safePortals.length > 0) {
    const portalLinks = safePortals
      .map((portal) => `[${portal.label.replace(/[\[\]]/g, '').trim()}](${portal.url})`)
      .join(' · ');
    footerLines.push(`<font color='grey'>${OPENDESIGN_BRAND.name} · ${OPENDESIGN_BRAND.slogan}</font> · ${portalLinks}`);
  }
  if (footerLines.length > 0) {
    elements.push({
      tag: 'markdown',
      content: footerLines.join('\n'),
    });
  }

  const header: Record<string, unknown> = {
    title: { tag: 'plain_text', content: resolvedTitle.slice(0, 80) },
    ...(resolvedSubtitle
      ? { subtitle: { tag: 'plain_text', content: resolvedSubtitle.slice(0, 100) } }
      : {}),
    template: feishuHeaderTemplate(message.cardTone),
    ...(tag
      ? {
          text_tag_list: [
            {
              tag: 'text_tag',
              text: { tag: 'plain_text', content: tag.text },
              color: tag.color,
            },
          ],
        }
      : {}),
  };

  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true, width_mode: 'fill' },
    ...(header ? { header } : {}),
    body: {
      direction: 'vertical',
      elements,
    },
  };
}

async function uploadFeishuImage(
  channel: DecryptedChannel,
  token: string,
  bytes: Buffer,
  filename: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const base = feishuBaseUrl(channel.config.domain);
  const form = new FormData();
  form.append('image_type', 'message');
  form.append('image', new Blob([new Uint8Array(bytes)]), filename);
  const res = await fetchImpl(`${base}/open-apis/im/v1/images`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const data = (await res.json().catch(() => ({}))) as { code?: number; data?: { image_key?: string } };
  if (!res.ok || data.code !== 0 || !data.data?.image_key) return null;
  return data.data.image_key;
}

async function uploadFeishuFile(
  channel: DecryptedChannel,
  token: string,
  bytes: Buffer,
  filename: string,
  mimeType: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const base = feishuBaseUrl(channel.config.domain);
  const form = new FormData();
  form.append('file_type', resolveFeishuFileType(filename, mimeType));
  form.append('file_name', filename);
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mimeType || 'application/octet-stream' }), filename);
  const res = await fetchImpl(`${base}/open-apis/im/v1/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const data = (await res.json().catch(() => ({}))) as { code?: number; data?: { file_key?: string } };
  if (!res.ok || data.code !== 0 || !data.data?.file_key) return null;
  return data.data.file_key;
}

async function uploadFeishuMedia(
  channel: DecryptedChannel,
  token: string,
  message: OutboundChannelMessage,
  fetchImpl: typeof fetch,
): Promise<{ uploadedImages: UploadedFeishuImage[]; uploadedFiles: Array<{ fileKey: string; filename: string }> }> {
  const uploadedImages: UploadedFeishuImage[] = [];
  const uploadedFiles: Array<{ fileKey: string; filename: string }> = [];
  if (!message.media || message.media.length === 0) {
    return { uploadedImages, uploadedFiles };
  }
  for (const item of message.media) {
    if (!item.bytes) continue;
    if (item.kind === 'image') {
      const imageKey = await uploadFeishuImage(channel, token, item.bytes, item.filename, fetchImpl).catch(() => null);
      if (imageKey) {
        uploadedImages.push({ imageKey, alt: item.filename || 'Image' });
      }
    } else {
      const fileKey = await uploadFeishuFile(channel, token, item.bytes, item.filename, item.mimeType, fetchImpl).catch(() => null);
      if (fileKey) {
        uploadedFiles.push({ fileKey, filename: item.filename });
      }
    }
  }
  return { uploadedImages, uploadedFiles };
}

async function sendFeishuFiles(
  endpoint: string,
  useReply: boolean,
  chatId: string,
  token: string,
  files: ReadonlyArray<{ fileKey: string; filename: string }>,
  fetchImpl: typeof fetch,
): Promise<void> {
  for (const file of files) {
    const body = useReply
      ? { msg_type: 'file', content: JSON.stringify({ file_key: file.fileKey }) }
      : { receive_id: chatId, msg_type: 'file', content: JSON.stringify({ file_key: file.fileKey }) };
    await fetchImpl(endpoint, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => {});
  }
}

export const feishuAdapter: ChannelAdapter = {
  platform: 'feishu',

  async testConnection(channel: DecryptedChannel, fetchImpl: typeof fetch = fetch): Promise<ChannelTestResult> {
    try {
      const token = await getFeishuTenantToken(channel, fetchImpl);
      const base = feishuBaseUrl(channel.config.domain);
      const res = await fetchImpl(`${base}/open-apis/bot/v3/info`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = (await res.json().catch(() => ({}))) as {
        code?: number;
        msg?: string;
        bot?: { app_name?: string; open_id?: string };
      };
      if (!res.ok || data.code !== 0) {
        return { ok: false, error: data.msg || `Feishu bot info check failed (${res.status})` };
      }
      const botIdentity: ChannelBotIdentity = {
        ...(data.bot?.open_id ? { botId: data.bot.open_id } : {}),
        ...(data.bot?.app_name ? { botName: data.bot.app_name } : {}),
      };
      return {
        ok: true,
        botIdentity,
        message: botIdentity.botName
          ? `Connected to ${botIdentity.botName}`
          : 'Feishu credentials verified.',
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Feishu connection failed.' };
    }
  },

  async handleWebhook(
    channel: DecryptedChannel,
    req: WebhookHttpInput,
    callbacks: AdapterInboundCallbacks,
  ): Promise<WebhookHttpOutput> {
    let payloadStr = req.rawBody;
    const lowerHeaders = Object.fromEntries(
      Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const encryptKey = channel.credentials.encryptKey?.trim();
    const expectedToken = channel.credentials.verificationToken?.trim();
    if (!encryptKey && !expectedToken) {
      return { status: 401, body: JSON.stringify({ error: 'Feishu webhook verification credentials are not configured.' }) };
    }
    const signature = lowerHeaders['x-lark-signature']?.trim() ?? '';
    if (encryptKey) {
      const ts = lowerHeaders['x-lark-request-timestamp']?.trim() ?? '';
      const nonce = lowerHeaders['x-lark-request-nonce']?.trim() ?? '';
      if (!signature || !ts || !nonce || !verifyFeishuSignature(encryptKey, ts, nonce, req.rawBody, signature)) {
        return { status: 401, body: JSON.stringify({ error: 'Invalid or missing Feishu signature' }) };
      }
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payloadStr) as Record<string, unknown>;
    } catch {
      return { status: 400, body: JSON.stringify({ error: 'Invalid JSON payload' }) };
    }

    if (typeof parsed.encrypt === 'string') {
      if (!encryptKey) {
        return { status: 400, body: JSON.stringify({ error: 'Encrypt Key is required for encrypted events' }) };
      }
      try {
        payloadStr = decryptFeishuPayload(encryptKey, parsed.encrypt);
        parsed = JSON.parse(payloadStr) as Record<string, unknown>;
      } catch {
        return { status: 401, body: JSON.stringify({ error: 'Failed to decrypt Feishu payload' }) };
      }
    }

    if (parsed.type === 'url_verification') {
      if (expectedToken && (typeof parsed.token !== 'string' || !parsed.token || !timingSafeEqualString(expectedToken, parsed.token))) {
        return { status: 401, body: JSON.stringify({ error: 'Invalid or missing verification token' }) };
      }
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challenge: parsed.challenge }),
      };
    }

    if (expectedToken) {
      const headerToken = (parsed.header as { token?: unknown } | undefined)?.token ?? parsed.token;
      if (typeof headerToken !== 'string' || !headerToken || !timingSafeEqualString(expectedToken, headerToken)) {
        return { status: 401, body: JSON.stringify({ error: 'Invalid or missing verification token' }) };
      }
    }

    const inbound = parseFeishuEventPayload(channel, parsed, channel.botIdentity?.botId);
    if (inbound) {
      void callbacks.onInbound(inbound).catch(() => {});
    }
    return { status: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 0 }) };
  },

  async startTransport(
    channel: DecryptedChannel,
    callbacks: AdapterInboundCallbacks,
    options?: AdapterRuntimeOptions,
  ): Promise<ActiveChannelTransport> {
    const fetchImpl = options?.fetchImpl ?? fetch;
    const appId = channel.credentials.appId?.trim();
    const appSecret = channel.credentials.appSecret?.trim();
    if (!appId || !appSecret) {
      throw new Error('Feishu App ID and App Secret are required for WebSocket mode.');
    }
    const base = feishuBaseUrl(channel.config.domain);
    let stopped = false;
    let activeWs: WebSocket | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 2000;
    let botOpenId = channel.botIdentity?.botId;

    const clearTimers = () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const connect = async () => {
      if (stopped || options?.signal?.aborted) return;
      try {
        await callbacks.onStatus?.('connecting', null);
        // Resolve bot identity once so group @mentions match reliably.
        if (!botOpenId) {
          const check = await feishuAdapter.testConnection(channel, fetchImpl);
          if (check.ok && check.botIdentity?.botId) {
            botOpenId = check.botIdentity.botId;
            await callbacks.onStatus?.('connecting', null, check.botIdentity);
          }
        }
        const endpointRes = await fetchImpl(`${base}/callback/ws/endpoint`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', locale: 'zh' },
          body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
        });
        const endpointData = (await endpointRes.json().catch(() => ({}))) as {
          code?: number;
          msg?: string;
          data?: { URL?: string; ClientConfig?: { PingInterval?: number; ReconnectInterval?: number } };
        };
        if (!endpointRes.ok || endpointData.code !== 0 || !endpointData.data?.URL) {
          throw new Error(endpointData.msg || `Feishu WS endpoint failed (${endpointRes.status})`);
        }
        const wsUrl = endpointData.data.URL;
        const parsedWs = new URL(wsUrl);
        const serviceId = Number.parseInt(parsedWs.searchParams.get('service_id') ?? '0', 10) || 0;
        const pingSec = Math.max(15, Number(endpointData.data.ClientConfig?.PingInterval ?? 90));

        if (stopped || options?.signal?.aborted) return;
        const ws = new WebSocket(wsUrl);
        ws.binaryType = 'arraybuffer';
        activeWs = ws;

        ws.addEventListener('open', () => {
          backoffMs = 2000;
          void callbacks.onStatus?.('connected', null);
          // Pre-warm tenant access token so the first inbound message does not pay an extra auth RTT.
          void getFeishuTenantToken(channel, fetchImpl).catch(() => {});
          pingTimer = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              const ping = encodePbbp2Frame({
                seqId: 0n,
                logId: 0n,
                service: serviceId,
                method: PBBP2_METHOD_CONTROL,
                headers: [{ key: 'type', value: 'ping' }],
              });
              ws.send(ping);
            }
          }, pingSec * 1000);
          if (typeof (pingTimer as unknown as { unref?: () => void }).unref === 'function') {
            (pingTimer as unknown as { unref: () => void }).unref();
          }
        });

        ws.addEventListener('message', (evt) => {
          void (async () => {
            const bytes = evt.data instanceof ArrayBuffer
              ? new Uint8Array(evt.data)
              : evt.data instanceof Uint8Array
                ? evt.data
                : null;
            if (!bytes) return;
            const frame = decodePbbp2Frame(bytes);
            if (frame.method === PBBP2_METHOD_CONTROL) {
              return;
            }
            if (frame.method === PBBP2_METHOD_DATA) {
              const msgType = getPbbp2Header(frame, 'type');
              // Always acknowledge within Feishu's 3-second deadline.
              const ackBytes = encodePbbp2Frame({
                ...frame,
                payload: Buffer.from(JSON.stringify({ code: 200 }), 'utf8'),
              });
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(ackBytes);
              }
              if ((msgType === 'event' || msgType === 'card') && frame.payload) {
                try {
                  const json = JSON.parse(Buffer.from(frame.payload).toString('utf8')) as Record<string, unknown>;
                  const inbound = parseFeishuEventPayload(channel, json, botOpenId);
                  if (inbound) {
                    void callbacks.onInbound(inbound).catch(() => {});
                  }
                } catch {
                  // Ignore malformed event payloads.
                }
              }
            }
          })();
        });

        ws.addEventListener('close', () => {
          clearTimers();
          if (stopped || options?.signal?.aborted) return;
          void callbacks.onStatus?.('connecting', 'Connection closed; reconnecting...');
          reconnectTimer = setTimeout(() => {
            void connect();
          }, backoffMs);
          backoffMs = Math.min(60_000, backoffMs * 2);
        });

        ws.addEventListener('error', () => {
          void callbacks.onStatus?.('error', 'Feishu WebSocket error');
        });
      } catch (error) {
        clearTimers();
        if (stopped || options?.signal?.aborted) return;
        const msg = error instanceof Error ? error.message : 'Feishu WebSocket connection failed';
        await callbacks.onStatus?.('error', msg);
        reconnectTimer = setTimeout(() => {
          void connect();
        }, backoffMs);
        backoffMs = Math.min(60_000, backoffMs * 2);
      }
    };

    const onAbort = () => {
      stopped = true;
      clearTimers();
      try { activeWs?.close(); } catch { /* noop */ }
    };
    options?.signal?.addEventListener('abort', onAbort, { once: true });
    await connect();

    return {
      async stop() {
        stopped = true;
        options?.signal?.removeEventListener('abort', onAbort);
        clearTimers();
        try { activeWs?.close(); } catch { /* noop */ }
        activeWs = null;
      },
    };
  },

  async sendMessage(
    channel: DecryptedChannel,
    message: OutboundChannelMessage,
    fetchImpl: typeof fetch = fetch,
  ): Promise<{ messageId?: string }> {
    const token = await getFeishuTenantToken(channel, fetchImpl);
    const base = feishuBaseUrl(channel.config.domain);
    const useReply = Boolean(message.replyToMessageId);
    const endpoint = useReply
      ? `${base}/open-apis/im/v1/messages/${encodeURIComponent(message.replyToMessageId!)}/reply`
      : `${base}/open-apis/im/v1/messages?receive_id_type=chat_id`;

    const { uploadedImages, uploadedFiles } = await uploadFeishuMedia(channel, token, message, fetchImpl);
    let lastMessageId: string | undefined;

    const useCard = shouldUseFeishuCard(message, uploadedImages.length);
    if (useCard) {
      const card = buildFeishuCardPayload(message, uploadedImages);
      const body = useReply
        ? { msg_type: 'interactive', content: JSON.stringify(card) }
        : { receive_id: message.chatId, msg_type: 'interactive', content: JSON.stringify(card) };
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as { code?: number; msg?: string; data?: { message_id?: string } };
      if (res.ok && data.code === 0) {
        await sendFeishuFiles(endpoint, useReply, message.chatId, token, uploadedFiles, fetchImpl);
        return { messageId: data.data?.message_id };
      }

      // Graceful fallback if card creation is rejected (e.g. strict tenant card limits).
      for (const img of uploadedImages) {
        const imgBody = useReply
          ? { msg_type: 'image', content: JSON.stringify({ image_key: img.imageKey }) }
          : { receive_id: message.chatId, msg_type: 'image', content: JSON.stringify({ image_key: img.imageKey }) };
        await fetchImpl(endpoint, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(imgBody),
        }).catch(() => {});
      }
      await sendFeishuFiles(endpoint, useReply, message.chatId, token, uploadedFiles, fetchImpl);

      const fallbackLines: string[] = [];
      if (message.title) fallbackLines.push(message.title);
      if (message.subtitle) fallbackLines.push(message.subtitle);
      const safeBody = sanitizeFeishuCardMarkdown(message.text, { hasUploadedImages: uploadedImages.length > 0 });
      if (safeBody) fallbackLines.push(safeBody);
      const safeFallbackLinks = (message.links ?? []).filter((link) => /^https?:\/\//i.test(link.url));
      if (safeFallbackLinks.length > 0) {
        fallbackLines.push(safeFallbackLinks.map((link) => `🔗 ${link.label}: ${link.url}`).join('\n'));
      }
      if (message.actions && message.actions.length > 0) {
        const kinds = new Set(message.actions.map((a) => a.kind));
        const isZh = isChineseText(`${message.title ?? ''} ${message.text}`);
        if (kinds.has('approve') && kinds.has('reject')) {
          fallbackLines.push(isZh ? '👉 回复 /approve 确认继续，或 /reject 取消' : '👉 Reply /approve to continue, or /reject to cancel');
        } else if (kinds.has('deploy')) {
          fallbackLines.push(isZh ? '🚀 回复 /deploy 发布在线链接' : '🚀 Reply /deploy to publish a live link');
        }
      }
      if (message.footer?.trim()) fallbackLines.push(message.footer.trim());
      const safeFallbackPortals = (message.brandPortals ?? [])
        .filter((portal) => /^https?:\/\//i.test(portal.url) && !safeFallbackLinks.some((l) => l.url === portal.url))
        .slice(0, 4);
      if (safeFallbackPortals.length > 0) {
        fallbackLines.push(
          `${OPENDESIGN_BRAND.name}\n${safeFallbackPortals.map((p) => `• ${p.label}: ${p.url}`).join('\n')}`,
        );
      }
      const fallbackText = fallbackLines.join('\n\n').trim() || 'Done.';
      const textChunks = chunkChannelText(fallbackText, 4000);
      for (const chunk of textChunks) {
        const textBody = useReply
          ? { msg_type: 'text', content: JSON.stringify({ text: chunk }) }
          : { receive_id: message.chatId, msg_type: 'text', content: JSON.stringify({ text: chunk }) };
        const fbRes = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(textBody),
        });
        const fbData = (await fbRes.json().catch(() => ({}))) as { code?: number; msg?: string; data?: { message_id?: string } };
        if (!fbRes.ok || fbData.code !== 0) {
          throw new Error(data.msg || fbData.msg || `Feishu send failed (${res.status})`);
        }
        lastMessageId = fbData.data?.message_id;
      }
      return { messageId: lastMessageId };
    }

    await sendFeishuFiles(endpoint, useReply, message.chatId, token, uploadedFiles, fetchImpl);

    const chunks = chunkChannelText(message.text, 4000);
    for (const chunk of chunks) {
      const body = useReply
        ? { msg_type: 'text', content: JSON.stringify({ text: chunk }) }
        : { receive_id: message.chatId, msg_type: 'text', content: JSON.stringify({ text: chunk }) };
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as { code?: number; msg?: string; data?: { message_id?: string } };
      if (!res.ok || data.code !== 0) {
        throw new Error(data.msg || `Feishu send failed (${res.status})`);
      }
      lastMessageId = data.data?.message_id;
    }
    return { messageId: lastMessageId };
  },

  async updateMessage(
    channel: DecryptedChannel,
    messageId: string,
    message: OutboundChannelMessage,
    fetchImpl: typeof fetch = fetch,
  ): Promise<void> {
    const token = await getFeishuTenantToken(channel, fetchImpl);
    const base = feishuBaseUrl(channel.config.domain);
    const { uploadedImages, uploadedFiles } = await uploadFeishuMedia(channel, token, message, fetchImpl);
    const card = buildFeishuCardPayload(message, uploadedImages);
    const res = await fetchImpl(`${base}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: JSON.stringify(card) }),
    });
    const data = (await res.json().catch(() => ({}))) as { code?: number; msg?: string };
    if (!res.ok || data.code !== 0) {
      throw new Error(data.msg || `Feishu card update failed (${res.status})`);
    }
    if (uploadedFiles.length > 0) {
      const useReply = Boolean(message.replyToMessageId);
      const endpoint = useReply
        ? `${base}/open-apis/im/v1/messages/${encodeURIComponent(message.replyToMessageId!)}/reply`
        : `${base}/open-apis/im/v1/messages?receive_id_type=chat_id`;
      await sendFeishuFiles(endpoint, useReply, message.chatId, token, uploadedFiles, fetchImpl);
    }
  },

  async addReaction(
    channel: DecryptedChannel,
    target: { chatId: string; messageId: string; threadId?: string },
    emoji: ChannelReactionEmoji,
    fetchImpl: typeof fetch = fetch,
  ): Promise<ChannelReactionHandle | null> {
    try {
      const token = await getFeishuTenantToken(channel, fetchImpl);
      const base = feishuBaseUrl(channel.config.domain);
      const candidates = emoji === 'working'
        ? ['Typing', 'OnIt']
        : emoji === 'waiting'
          ? ['THINKING', 'OnIt']
          : emoji === 'done'
            ? ['DONE', 'OK']
            : ['SWEAT', 'THINKING'];
      for (const emojiType of candidates) {
        const res = await fetchImpl(
          `${base}/open-apis/im/v1/messages/${encodeURIComponent(target.messageId)}/reactions`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ reaction_type: { emoji_type: emojiType } }),
          },
        );
        const data = (await res.json().catch(() => ({}))) as { code?: number; data?: { reaction_id?: string } };
        if (res.ok && data.code === 0) {
          return { emoji: emojiType, ...(data.data?.reaction_id ? { reactionId: data.data.reaction_id } : {}) };
        }
      }
      return null;
    } catch {
      return null;
    }
  },

  async removeReaction(
    channel: DecryptedChannel,
    target: { chatId: string; messageId: string; threadId?: string },
    handle: ChannelReactionHandle,
    fetchImpl: typeof fetch = fetch,
  ): Promise<void> {
    if (!handle.reactionId) return;
    try {
      const token = await getFeishuTenantToken(channel, fetchImpl);
      const base = feishuBaseUrl(channel.config.domain);
      await fetchImpl(
        `${base}/open-apis/im/v1/messages/${encodeURIComponent(target.messageId)}/reactions/${encodeURIComponent(handle.reactionId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        },
      );
    } catch {
      // Best-effort cleanup.
    }
  },
};
