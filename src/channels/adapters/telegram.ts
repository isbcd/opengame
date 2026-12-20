import { chunkChannelText, type ChannelBotIdentity, type ChannelTestResult } from '../../../shared/channels.ts';
import { OPENDESIGN_BRAND } from '../brand.ts';
import { timingSafeEqualString } from '../crypto.ts';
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

function telegramApiUrl(token: string, method: string): string {
  return `https://api.telegram.org/bot${token}/${method}`;
}

export async function registerTelegramWebhook(
  botToken: string,
  webhookUrl: string,
  secretToken?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetchImpl(telegramApiUrl(botToken, 'setWebhook'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: webhookUrl,
      ...(secretToken ? { secret_token: secretToken } : {}),
      allowed_updates: ['message', 'callback_query'],
    }),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
  if (!res.ok || !data.ok) {
    return { ok: false, error: data.description || `Telegram setWebhook failed (${res.status})` };
  }
  return { ok: true };
}

function parseTelegramUpdate(
  channel: DecryptedChannel,
  update: Record<string, unknown>,
  botUsername?: string,
): InboundChannelEvent | null {
  const callbackQuery = update.callback_query as {
    id?: string;
    from?: { id?: number; username?: string; first_name?: string };
    data?: string;
    message?: {
      message_id?: number;
      chat?: { id?: number; type?: string };
      message_thread_id?: number;
    };
  } | undefined;
  if (callbackQuery?.message?.chat?.id !== undefined && callbackQuery.data) {
    const [kindRaw, targetId] = callbackQuery.data.split(':');
    const kind = kindRaw === 'approve' || kindRaw === 'reject' || kindRaw === 'deploy' ? kindRaw : undefined;
    if (!kind) return null;
    const chatId = String(callbackQuery.message.chat.id);
    const threadId = callbackQuery.message.message_thread_id !== undefined
      ? String(callbackQuery.message.message_thread_id)
      : undefined;
    return {
      channelId: channel.id,
      platform: 'telegram',
      eventId: String(update.update_id ?? callbackQuery.id ?? Date.now()),
      chatId,
      threadKey: threadId ? `${chatId}:${threadId}` : chatId,
      threadId,
      messageId: callbackQuery.message.message_id !== undefined ? String(callbackQuery.message.message_id) : undefined,
      senderId: String(callbackQuery.from?.id ?? 'unknown'),
      senderName: callbackQuery.from?.username || callbackQuery.from?.first_name,
      chatType: callbackQuery.message.chat.type === 'private' ? 'dm' : 'group',
      isMentioned: true,
      text: targetId ? `/${kind} ${targetId}` : `/${kind}`,
      interactionAction: { kind, targetId },
    };
  }

  const msg = update.message as {
    message_id?: number;
    message_thread_id?: number;
    from?: { id?: number; username?: string; first_name?: string; is_bot?: boolean };
    chat?: { id?: number; type?: string };
    text?: string;
    caption?: string;
  } | undefined;
  if (!msg || msg.from?.is_bot || msg.chat?.id === undefined) return null;

  const rawText = (msg.text ?? msg.caption ?? '').trim();
  if (!rawText) return null;

  const chatType: 'dm' | 'group' = msg.chat.type === 'private' ? 'dm' : 'group';
  const normalizedUsername = botUsername?.replace(/^@/, '').toLowerCase();
  const mentionHit = normalizedUsername
    ? rawText.toLowerCase().includes(`@${normalizedUsername}`)
    : /@\w+/.test(rawText);
  const isCommand = rawText.startsWith('/');
  const isMentioned = chatType === 'dm' || mentionHit || isCommand;

  // Strip @BotUsername suffix from slash commands (e.g. /help@mybot -> /help)
  let cleaned = rawText;
  if (normalizedUsername) {
    cleaned = cleaned.replace(new RegExp(`@${normalizedUsername}\\b`, 'ig'), '').trim();
  }

  const chatId = String(msg.chat.id);
  const threadId = msg.message_thread_id !== undefined ? String(msg.message_thread_id) : undefined;
  return {
    channelId: channel.id,
    platform: 'telegram',
    eventId: String(update.update_id ?? msg.message_id ?? Date.now()),
    chatId,
    threadKey: threadId ? `${chatId}:${threadId}` : chatId,
    threadId,
    messageId: msg.message_id !== undefined ? String(msg.message_id) : undefined,
    senderId: String(msg.from?.id ?? 'unknown'),
    senderName: msg.from?.username || msg.from?.first_name,
    chatType,
    isMentioned,
    text: cleaned || rawText,
  };
}

function isLoopbackUrl(url: string): boolean {
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(url);
}

function isCanonicalBrandUrl(url: string): boolean {
  return /^https:\/\/(?:apps\.open-design\.ai|open-design\.ai|github\.com\/nexu-io\/|discord\.com\/)/i.test(url);
}

export function buildInlineKeyboard(message: OutboundChannelMessage): Record<string, unknown> | undefined {
  const rows: Array<Array<Record<string, unknown>>> = [];
  if (message.actions && message.actions.length > 0) {
    rows.push(
      message.actions.slice(0, 3).map((act) => ({
        text: act.label.slice(0, 40),
        callback_data: `${act.kind}:${act.id}`.slice(0, 64),
      })),
    );
  }
  const publicLinks = (message.links ?? [])
    .filter((link) => /^https?:\/\//i.test(link.url) && !isLoopbackUrl(link.url))
    .slice(0, 4);
  for (let i = 0; i < publicLinks.length; i += 2) {
    rows.push(
      publicLinks.slice(i, i + 2).map((link) => ({
        text: link.label.slice(0, 40),
        url: link.url,
      })),
    );
  }
  return rows.length > 0 ? { inline_keyboard: rows } : undefined;
}

export function formatTelegramOutboundText(message: OutboundChannelMessage): string {
  const hasMetadata = Boolean(
    message.title?.trim()
    || message.subtitle?.trim()
    || message.footer?.trim()
    || (message.links && message.links.length > 0)
    || (message.brandPortals && message.brandPortals.length > 0),
  );
  if (!hasMetadata) {
    return message.text;
  }

  const isZh = /[\u4e00-\u9fff]/.test(`${message.title ?? ''} ${message.subtitle ?? ''} ${message.text} ${message.footer ?? ''}`);
  const sections: string[] = [];

  const headerLines: string[] = [];
  const rawTitle = message.title?.trim();
  if (rawTitle) {
    const statusLabel = message.statusLabel?.trim();
    headerLines.push(statusLabel && !rawTitle.includes(statusLabel) ? `${rawTitle} · ${statusLabel}` : rawTitle);
  }
  if (message.subtitle?.trim()) headerLines.push(message.subtitle.trim());
  if (headerLines.length > 0) sections.push(headerLines.join('\n'));

  const body = (message.text || '').trim();
  if (body) sections.push(body);

  const buttonUrls = new Set(
    (message.links ?? [])
      .filter((l) => /^https?:\/\//i.test(l.url) && !isLoopbackUrl(l.url))
      .slice(0, 4)
      .map((l) => l.url),
  );

  // Telegram inline URL buttons reject loopback origins; surface those links safely in message text.
  const loopbackLinks = (message.links ?? [])
    .filter((l) => /^https?:\/\//i.test(l.url) && isLoopbackUrl(l.url) && !body.includes(l.url));
  if (loopbackLinks.length > 0) {
    sections.push(loopbackLinks.map((l) => `🔗 ${l.label}: ${l.url}`).join('\n'));
  }

  if (message.footer?.trim()) {
    sections.push(`💬 ${message.footer.trim()}`);
  }

  if (message.brandPortals && message.brandPortals.length > 0) {
    const shown = new Set(buttonUrls);
    for (const l of loopbackLinks) shown.add(l.url);
    const uniquePortals = message.brandPortals.filter((p) => {
      if (!/^https?:\/\//i.test(p.url)) return false;
      if (body.includes(p.url) || shown.has(p.url)) return false;
      shown.add(p.url);
      return true;
    });
    const preferred = [
      ...uniquePortals.filter((p) => isCanonicalBrandUrl(p.url)),
      ...uniquePortals.filter((p) => !isCanonicalBrandUrl(p.url) && !isLoopbackUrl(p.url)),
      ...uniquePortals.filter((p) => isLoopbackUrl(p.url)),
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

export const telegramAdapter: ChannelAdapter = {
  platform: 'telegram',

  async testConnection(channel: DecryptedChannel, fetchImpl: typeof fetch = fetch): Promise<ChannelTestResult> {
    const botToken = channel.credentials.botToken?.trim();
    if (!botToken) {
      return { ok: false, error: 'Telegram Bot Token is required.' };
    }
    try {
      const res = await fetchImpl(telegramApiUrl(botToken, 'getMe'));
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        description?: string;
        result?: { id?: number; username?: string; first_name?: string };
      };
      if (!res.ok || !data.ok || !data.result) {
        return { ok: false, error: data.description || `Telegram auth failed (${res.status})` };
      }
      const botIdentity: ChannelBotIdentity = {
        botId: String(data.result.id ?? ''),
        botUsername: data.result.username,
        botName: data.result.first_name || data.result.username,
      };
      return {
        ok: true,
        botIdentity,
        message: data.result.username ? `Connected as @${data.result.username}` : 'Telegram token verified.',
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Telegram connection failed.' };
    }
  },

  async handleWebhook(
    channel: DecryptedChannel,
    req: WebhookHttpInput,
    callbacks: AdapterInboundCallbacks,
  ): Promise<WebhookHttpOutput> {
    const lowerHeaders = Object.fromEntries(
      Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const expectedSecret = channel.credentials.webhookSecret?.trim();
    if (!expectedSecret) {
      return { status: 401, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Telegram webhook secret token is not configured.' }) };
    }
    const actual = lowerHeaders['x-telegram-bot-api-secret-token'] ?? '';
    if (!timingSafeEqualString(expectedSecret, actual)) {
      return { status: 401, body: JSON.stringify({ error: 'Invalid Telegram secret token' }) };
    }
    let update: Record<string, unknown>;
    try {
      update = JSON.parse(req.rawBody) as Record<string, unknown>;
    } catch {
      return { status: 400, body: JSON.stringify({ error: 'Invalid JSON update' }) };
    }
    const inbound = parseTelegramUpdate(channel, update, channel.botIdentity?.botUsername);
    if (inbound) {
      void callbacks.onInbound(inbound).catch(() => {});
    }
    return { status: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ok: true }) };
  },

  async startTransport(
    channel: DecryptedChannel,
    callbacks: AdapterInboundCallbacks,
    options?: AdapterRuntimeOptions,
  ): Promise<ActiveChannelTransport> {
    const fetchImpl = options?.fetchImpl ?? fetch;
    const botToken = channel.credentials.botToken?.trim();
    if (!botToken) {
      throw new Error('Telegram Bot Token is required for polling mode.');
    }
    let stopped = false;
    let offset = 0;
    let backoffMs = 2000;
    let botUsername = channel.botIdentity?.botUsername;
    const abortController = new AbortController();
    const onParentAbort = () => {
      stopped = true;
      abortController.abort();
    };
    options?.signal?.addEventListener('abort', onParentAbort, { once: true });

    const loop = async () => {
      try {
        await callbacks.onStatus?.('connecting', null);
        const me = await telegramAdapter.testConnection(channel, fetchImpl);
        if (!me.ok) {
          await callbacks.onStatus?.('error', me.error ?? 'Telegram auth failed');
          return;
        }
        botUsername = me.botIdentity?.botUsername;
        // Clear any stale webhook so getUpdates succeeds cleanly.
        await fetchImpl(telegramApiUrl(botToken, 'deleteWebhook'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ drop_pending_updates: false }),
          signal: abortController.signal,
        }).catch(() => {});
        await callbacks.onStatus?.('connected', null, me.botIdentity);
      } catch (error) {
        await callbacks.onStatus?.('error', error instanceof Error ? error.message : 'Telegram startup failed');
        return;
      }

      while (!stopped && !abortController.signal.aborted) {
        try {
          const res = await fetchImpl(telegramApiUrl(botToken, 'getUpdates'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              offset,
              timeout: 25,
              allowed_updates: ['message', 'callback_query'],
            }),
            signal: abortController.signal,
          });
          const data = (await res.json().catch(() => ({}))) as {
            ok?: boolean;
            description?: string;
            result?: Array<Record<string, unknown>>;
          };
          if (!res.ok || !data.ok) {
            throw new Error(data.description || `Telegram getUpdates failed (${res.status})`);
          }
          backoffMs = 2000;
          for (const update of data.result ?? []) {
            const updateId = Number(update.update_id ?? 0);
            if (updateId >= offset) offset = updateId + 1;
            const inbound = parseTelegramUpdate(channel, update, botUsername);
            if (inbound) {
              void callbacks.onInbound(inbound).catch(() => {});
            }
          }
        } catch (error) {
          if (stopped || abortController.signal.aborted) break;
          await callbacks.onStatus?.('error', error instanceof Error ? error.message : 'Telegram polling error');
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          backoffMs = Math.min(30_000, backoffMs * 2);
        }
      }
    };

    void loop();
    return {
      async stop() {
        stopped = true;
        options?.signal?.removeEventListener('abort', onParentAbort);
        abortController.abort();
      },
    };
  },

  async sendTyping(
    channel: DecryptedChannel,
    target: { chatId: string; threadId?: string },
    fetchImpl: typeof fetch = fetch,
  ): Promise<void> {
    const botToken = channel.credentials.botToken?.trim();
    if (!botToken) return;
    await fetchImpl(telegramApiUrl(botToken, 'sendChatAction'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: target.chatId,
        action: 'typing',
        ...(target.threadId ? { message_thread_id: Number(target.threadId) } : {}),
      }),
    }).catch(() => {});
  },

  async sendMessage(
    channel: DecryptedChannel,
    message: OutboundChannelMessage,
    fetchImpl: typeof fetch = fetch,
  ): Promise<{ messageId?: string }> {
    const botToken = channel.credentials.botToken?.trim();
    if (!botToken) throw new Error('Telegram Bot Token is required.');

    // Upload inline media natively when binary bytes are present.
    if (message.media && message.media.length > 0) {
      for (const item of message.media.slice(0, 3)) {
        if (!item.bytes) continue;
        const method = item.kind === 'video' ? 'sendVideo' : item.kind === 'audio' ? 'sendAudio' : item.kind === 'image' ? 'sendPhoto' : 'sendDocument';
        const field = item.kind === 'video' ? 'video' : item.kind === 'audio' ? 'audio' : item.kind === 'image' ? 'photo' : 'document';
        const form = new FormData();
        form.append('chat_id', message.chatId);
        if (message.threadId) form.append('message_thread_id', message.threadId);
        form.append(field, new Blob([new Uint8Array(item.bytes)], { type: item.mimeType }), item.filename);
        await fetchImpl(telegramApiUrl(botToken, method), { method: 'POST', body: form }).catch(() => {});
      }
    }

    const bodyText = formatTelegramOutboundText(message);
    const chunks = chunkChannelText(bodyText, 4096);
    if (chunks.length === 0) return {};
    const replyMarkup = buildInlineKeyboard(message);
    let lastId: string | undefined;

    for (let i = 0; i < chunks.length; i += 1) {
      const isLast = i === chunks.length - 1;
      const res = await fetchImpl(telegramApiUrl(botToken, 'sendMessage'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: message.chatId,
          text: chunks[i],
          ...(message.threadId ? { message_thread_id: Number(message.threadId) } : {}),
          ...(i === 0 && message.replyToMessageId ? { reply_to_message_id: Number(message.replyToMessageId) } : {}),
          ...(isLast && replyMarkup ? { reply_markup: replyMarkup } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        description?: string;
        result?: { message_id?: number };
      };
      if (!res.ok || !data.ok) {
        throw new Error(data.description || `Telegram sendMessage failed (${res.status})`);
      }
      if (data.result?.message_id !== undefined) {
        lastId = String(data.result.message_id);
      }
    }
    return { messageId: lastId };
  },

  async updateMessage(
    channel: DecryptedChannel,
    messageId: string,
    message: OutboundChannelMessage,
    fetchImpl: typeof fetch = fetch,
  ): Promise<void> {
    const botToken = channel.credentials.botToken?.trim();
    if (!botToken) return;
    if (message.media && message.media.length > 0) {
      for (const item of message.media.slice(0, 3)) {
        if (!item.bytes) continue;
        const method = item.kind === 'video' ? 'sendVideo' : item.kind === 'audio' ? 'sendAudio' : item.kind === 'image' ? 'sendPhoto' : 'sendDocument';
        const field = item.kind === 'video' ? 'video' : item.kind === 'audio' ? 'audio' : item.kind === 'image' ? 'photo' : 'document';
        const form = new FormData();
        form.append('chat_id', message.chatId);
        if (message.threadId) form.append('message_thread_id', message.threadId);
        form.append(field, new Blob([new Uint8Array(item.bytes)], { type: item.mimeType }), item.filename);
        await fetchImpl(telegramApiUrl(botToken, method), { method: 'POST', body: form }).catch(() => {});
      }
    }
    const replyMarkup = buildInlineKeyboard(message);
    const res = await fetchImpl(telegramApiUrl(botToken, 'editMessageText'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: message.chatId,
        message_id: Number(messageId),
        text: formatTelegramOutboundText(message).slice(0, 4096),
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (!res.ok || (!data.ok && !/message is not modified/i.test(data.description ?? ''))) {
      throw new Error(data.description || `Telegram editMessageText failed (${res.status})`);
    }
  },

  async addReaction(
    channel: DecryptedChannel,
    target: { chatId: string; messageId: string; threadId?: string },
    emoji: ChannelReactionEmoji,
    fetchImpl: typeof fetch = fetch,
  ): Promise<ChannelReactionHandle | null> {
    const botToken = channel.credentials.botToken?.trim();
    if (!botToken) return null;
    const glyph = emoji === 'working' ? '👀' : emoji === 'waiting' ? '🤔' : emoji === 'done' ? '👍' : '😢';
    try {
      const res = await fetchImpl(telegramApiUrl(botToken, 'setMessageReaction'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: target.chatId,
          message_id: Number(target.messageId),
          reaction: [{ type: 'emoji', emoji: glyph }],
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean };
      return res.ok && data.ok ? { emoji: glyph } : null;
    } catch {
      return null;
    }
  },

  async removeReaction(
    channel: DecryptedChannel,
    target: { chatId: string; messageId: string; threadId?: string },
    _handle: ChannelReactionHandle,
    fetchImpl: typeof fetch = fetch,
  ): Promise<void> {
    const botToken = channel.credentials.botToken?.trim();
    if (!botToken) return;
    await fetchImpl(telegramApiUrl(botToken, 'setMessageReaction'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: target.chatId,
        message_id: Number(target.messageId),
        reaction: [],
      }),
    }).catch(() => {});
  },
};
