import { chunkChannelText, type ChannelBotIdentity, type ChannelTestResult } from '../../../shared/channels.ts';
import { OPENDESIGN_BRAND } from '../brand.ts';
import { verifyDiscordEd25519 } from '../crypto.ts';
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

const DISCORD_API = 'https://discord.com/api/v10';
// GUILDS (1<<0) | GUILD_MESSAGES (1<<9) | DIRECT_MESSAGES (1<<12) | MESSAGE_CONTENT (1<<15)
const DISCORD_GATEWAY_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

export function stripDiscordMentions(text: string, botUserId?: string): string {
  if (botUserId) {
    return text.replace(new RegExp(`<@!?${botUserId}>`, 'g'), '').trim();
  }
  return text.replace(/<@!?\d+>/g, '').trim();
}

function discordEmbedColor(tone?: OutboundChannelMessage['cardTone']): number {
  switch (tone) {
    case 'working':
      return 0x3b82f6;
    case 'done':
      return 0x22c55e;
    case 'approval':
      return 0xf59e0b;
    case 'error':
      return 0xef4444;
    default:
      return 0x6366f1;
  }
}

export function buildDiscordMessagePayload(message: OutboundChannelMessage): {
  embeds?: Array<Record<string, unknown>>;
  components?: Array<Record<string, unknown>>;
} {
  const safeLinks = (message.links ?? [])
    .filter((link) => /^https?:\/\//i.test(link.url))
    .slice(0, 4);
  const safePortals = (message.brandPortals ?? [])
    .filter((portal) => /^https?:\/\//i.test(portal.url))
    .slice(0, 6);
  const hasRichMeta = Boolean(
    message.forceCard
    || message.title?.trim()
    || message.subtitle?.trim()
    || message.footer?.trim()
    || safeLinks.length > 0
    || safePortals.length > 0
    || message.cardTone,
  );

  const components: Array<Record<string, unknown>> = [];
  if (message.actions && message.actions.length > 0) {
    components.push({
      type: 1,
      components: message.actions.slice(0, 5).map((act) => ({
        type: 2,
        style: act.kind === 'approve' || act.kind === 'deploy' ? 3 : 4,
        label: act.label.slice(0, 80),
        custom_id: `${act.kind}:${act.id}`.slice(0, 100),
      })),
    });
  }
  if (safeLinks.length > 0) {
    components.push({
      type: 1,
      components: safeLinks.map((link) => ({
        type: 2,
        style: 5,
        label: link.label.slice(0, 80),
        url: link.url,
      })),
    });
  }

  let embeds: Array<Record<string, unknown>> | undefined;
  if (hasRichMeta) {
    const descParts: string[] = [];
    if (message.subtitle?.trim()) {
      descParts.push(`**${message.subtitle.trim()}**`);
    }
    if (safePortals.length > 0) {
      descParts.push(
        safePortals
          .map((p) => `[${p.label.replace(/[\[\]]/g, '').trim()}](${p.url})`)
          .join(' · '),
      );
    }
    const isZh = /[\u4e00-\u9fff]/.test(`${message.title ?? ''} ${message.subtitle ?? ''} ${message.text} ${message.footer ?? ''}`);
    const footerText = message.footer?.trim()
      ? `${message.footer.trim().slice(0, 140)} · ${OPENDESIGN_BRAND.name}`
      : `${OPENDESIGN_BRAND.name} · ${OPENDESIGN_BRAND.slogan} · ${isZh ? OPENDESIGN_BRAND.taglineZh : OPENDESIGN_BRAND.taglineEn}`;
    embeds = [{
      author: { name: OPENDESIGN_BRAND.name, url: OPENDESIGN_BRAND.websiteUrl },
      color: discordEmbedColor(message.cardTone),
      title: (message.title?.trim() || OPENDESIGN_BRAND.name).slice(0, 256),
      ...(descParts.length > 0 ? { description: descParts.join('\n').slice(0, 4096) } : {}),
      footer: { text: footerText.slice(0, 2048) },
    }];
  }

  return {
    ...(embeds ? { embeds } : {}),
    ...(components.length > 0 ? { components: components.slice(0, 5) } : {}),
  };
}

export const discordAdapter: ChannelAdapter = {
  platform: 'discord',

  async testConnection(channel: DecryptedChannel, fetchImpl: typeof fetch = fetch): Promise<ChannelTestResult> {
    const botToken = channel.credentials.botToken?.trim();
    if (!botToken) {
      return { ok: false, error: 'Discord Bot Token is required.' };
    }
    try {
      const res = await fetchImpl(`${DISCORD_API}/users/@me`, {
        headers: { Authorization: `Bot ${botToken}` },
      });
      const data = (await res.json().catch(() => ({}))) as {
        id?: string;
        username?: string;
        global_name?: string;
        message?: string;
      };
      if (!res.ok || !data.id) {
        return { ok: false, error: data.message || `Discord auth failed (${res.status})` };
      }
      const botIdentity: ChannelBotIdentity = {
        botId: data.id,
        botUsername: data.username,
        botName: data.global_name || data.username,
      };
      return {
        ok: true,
        botIdentity,
        message: `Connected as @${data.username ?? data.id}`,
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Discord connection failed.' };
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
    const publicKey = channel.credentials.publicKey?.trim();
    if (!publicKey) {
      return { status: 401, body: JSON.stringify({ error: 'Discord Public Key is not configured.' }) };
    }
    const sig = lowerHeaders['x-signature-ed25519'] ?? '';
    const ts = lowerHeaders['x-signature-timestamp'] ?? '';
    if (!verifyDiscordEd25519(publicKey, ts, req.rawBody, sig)) {
      return { status: 401, body: JSON.stringify({ error: 'Invalid Discord Ed25519 signature' }) };
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(req.rawBody) as Record<string, unknown>;
    } catch {
      return { status: 400, body: JSON.stringify({ error: 'Invalid JSON body' }) };
    }

    // Op 1 PING -> PONG
    if (payload.type === 1) {
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 1 }),
      };
    }

    const appId = String(payload.application_id ?? channel.credentials.applicationId ?? '');
    const interactionToken = typeof payload.token === 'string' ? payload.token : undefined;
    const channelId = String(payload.channel_id ?? '');
    const member = payload.member as { user?: { id?: string; username?: string } } | undefined;
    const user = (payload.user as { id?: string; username?: string } | undefined) ?? member?.user;
    const data = payload.data as {
      name?: string;
      custom_id?: string;
      options?: Array<{ value?: unknown }>;
    } | undefined;

    if (payload.type === 2 && channelId && data?.name) {
      const arg = data.options?.map((o) => String(o.value ?? '')).filter(Boolean).join(' ').trim() ?? '';
      const text = arg ? `/${data.name} ${arg}` : `/${data.name}`;
      const inbound: InboundChannelEvent = {
        channelId: channel.id,
        platform: 'discord',
        eventId: String(payload.id ?? Date.now()),
        chatId: channelId,
        threadKey: channelId,
        senderId: user?.id ?? 'unknown',
        senderName: user?.username,
        chatType: payload.guild_id ? 'group' : 'dm',
        isMentioned: true,
        text,
        ...(interactionToken && appId ? { contextMeta: { interactionToken, applicationId: appId } } : {}),
      };
      void callbacks.onInbound(inbound).catch(() => {});
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 5 }), // DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE
      };
    }

    if (payload.type === 3 && channelId && data?.custom_id) {
      const [kindRaw, targetId] = data.custom_id.split(':');
      const kind = kindRaw === 'approve' || kindRaw === 'reject' || kindRaw === 'deploy' ? kindRaw : undefined;
      if (kind) {
        const inbound: InboundChannelEvent = {
          channelId: channel.id,
          platform: 'discord',
          eventId: String(payload.id ?? Date.now()),
          chatId: channelId,
          threadKey: channelId,
          senderId: user?.id ?? 'unknown',
          senderName: user?.username,
          chatType: payload.guild_id ? 'group' : 'dm',
          isMentioned: true,
          text: targetId ? `/${kind} ${targetId}` : `/${kind}`,
          interactionAction: { kind, targetId },
          ...(interactionToken && appId ? { contextMeta: { interactionToken, applicationId: appId } } : {}),
        };
        void callbacks.onInbound(inbound).catch(() => {});
      }
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 6 }), // DEFERRED_UPDATE_MESSAGE
      };
    }

    return { status: 200, headers: { 'Content-Type': 'application/json' }, body: '{}' };
  },

  async startTransport(
    channel: DecryptedChannel,
    callbacks: AdapterInboundCallbacks,
    options?: AdapterRuntimeOptions,
  ): Promise<ActiveChannelTransport> {
    const fetchImpl = options?.fetchImpl ?? fetch;
    const botToken = channel.credentials.botToken?.trim();
    if (!botToken) {
      throw new Error('Discord Bot Token is required for Gateway mode.');
    }

    let stopped = false;
    let activeWs: WebSocket | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 2000;
    let seq: number | null = null;
    let sessionId: string | null = null;
    let resumeUrl: string | null = null;
    let botUserId = channel.botIdentity?.botId;

    const clearTimers = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const connect = async (useResume: boolean) => {
      if (stopped || options?.signal?.aborted) return;
      try {
        await callbacks.onStatus?.('connecting', null);
        let wsUrl = useResume && resumeUrl ? resumeUrl : '';
        if (!wsUrl) {
          const gwRes = await fetchImpl(`${DISCORD_API}/gateway/bot`, {
            headers: { Authorization: `Bot ${botToken}` },
          });
          const gwData = (await gwRes.json().catch(() => ({}))) as { url?: string; message?: string };
          if (!gwRes.ok || !gwData.url) {
            throw new Error(gwData.message || `Discord gateway lookup failed (${gwRes.status})`);
          }
          wsUrl = gwData.url;
        }
        const finalUrl = `${wsUrl.replace(/\/+$/, '')}/?v=10&encoding=json`;
        if (stopped || options?.signal?.aborted) return;

        const ws = new WebSocket(finalUrl);
        activeWs = ws;

        ws.addEventListener('message', (evt) => {
          if (typeof evt.data !== 'string') return;
          let payload: { op: number; s?: number | null; t?: string | null; d?: Record<string, unknown> };
          try {
            payload = JSON.parse(evt.data) as typeof payload;
          } catch {
            return;
          }
          if (typeof payload.s === 'number') seq = payload.s;

          if (payload.op === 10) {
            // HELLO
            const intervalMs = Math.max(10_000, Number(payload.d?.heartbeat_interval ?? 41_250));
            if (heartbeatTimer) clearInterval(heartbeatTimer);
            const sendHeartbeat = () => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ op: 1, d: seq }));
              }
            };
            heartbeatTimer = setInterval(sendHeartbeat, intervalMs);
            if (typeof (heartbeatTimer as unknown as { unref?: () => void }).unref === 'function') {
              (heartbeatTimer as unknown as { unref: () => void }).unref();
            }
            if (useResume && sessionId && seq !== null) {
              ws.send(JSON.stringify({ op: 6, d: { token: botToken, session_id: sessionId, seq } }));
            } else {
              ws.send(JSON.stringify({
                op: 2,
                d: {
                  token: botToken,
                  intents: DISCORD_GATEWAY_INTENTS,
                  properties: { os: 'linux', browser: 'openmotion', device: 'openmotion' },
                },
              }));
            }
          } else if (payload.op === 1) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ op: 1, d: seq }));
            }
          } else if (payload.op === 7) {
            // RECONNECT
            try { ws.close(); } catch { /* noop */ }
          } else if (payload.op === 9) {
            // INVALID_SESSION
            sessionId = null;
            seq = null;
            try { ws.close(); } catch { /* noop */ }
          } else if (payload.op === 0 && payload.t === 'READY' && payload.d) {
            backoffMs = 2000;
            const user = payload.d.user as { id?: string; username?: string; global_name?: string } | undefined;
            botUserId = user?.id;
            sessionId = typeof payload.d.session_id === 'string' ? payload.d.session_id : null;
            resumeUrl = typeof payload.d.resume_gateway_url === 'string' ? payload.d.resume_gateway_url : null;
            void callbacks.onStatus?.('connected', null, user ? {
              botId: user.id,
              botUsername: user.username,
              botName: user.global_name || user.username,
            } : undefined);
          } else if (payload.op === 0 && payload.t === 'MESSAGE_CREATE' && payload.d) {
            const msg = payload.d;
            const author = msg.author as { id?: string; username?: string; bot?: boolean } | undefined;
            if (!author || author.bot) return;
            const chatId = String(msg.channel_id ?? '');
            const messageId = String(msg.id ?? '');
            if (!chatId || !messageId) return;
            const guildId = typeof msg.guild_id === 'string' ? msg.guild_id : undefined;
            const chatType: 'dm' | 'group' = guildId ? 'group' : 'dm';
            const mentions = Array.isArray(msg.mentions) ? (msg.mentions as Array<{ id?: string }>) : [];
            const isMentioned = chatType === 'dm'
              || (botUserId ? mentions.some((m) => m.id === botUserId) : false);
            const rawContent = typeof msg.content === 'string' ? msg.content : '';
            const text = stripDiscordMentions(rawContent, botUserId);
            const attachments = Array.isArray(msg.attachments)
              ? (msg.attachments as Array<{ filename?: string; content_type?: string; url?: string }>)
                  .filter((a) => typeof a.url === 'string')
                  .slice(0, 5)
                  .map((a) => ({
                    filename: a.filename || 'attachment',
                    mimeType: a.content_type || 'application/octet-stream',
                    url: a.url,
                  }))
              : undefined;
            if (!text && (!attachments || attachments.length === 0)) return;
            const inbound: InboundChannelEvent = {
              channelId: channel.id,
              platform: 'discord',
              eventId: messageId,
              chatId,
              threadKey: chatId,
              messageId,
              senderId: author.id ?? 'unknown',
              senderName: author.username,
              chatType,
              isMentioned,
              text: text || 'Please inspect the attached file(s).',
              ...(attachments && attachments.length > 0 ? { attachments } : {}),
            };
            void callbacks.onInbound(inbound).catch(() => {});
          }
        });

        ws.addEventListener('close', () => {
          clearTimers();
          if (stopped || options?.signal?.aborted) return;
          void callbacks.onStatus?.('connecting', 'Discord Gateway closed; reconnecting...');
          const canResume = Boolean(sessionId && resumeUrl);
          reconnectTimer = setTimeout(() => {
            void connect(canResume);
          }, backoffMs);
          backoffMs = Math.min(60_000, backoffMs * 2);
        });

        ws.addEventListener('error', () => {
          void callbacks.onStatus?.('error', 'Discord Gateway WebSocket error');
        });
      } catch (error) {
        clearTimers();
        if (stopped || options?.signal?.aborted) return;
        await callbacks.onStatus?.('error', error instanceof Error ? error.message : 'Discord Gateway failed');
        reconnectTimer = setTimeout(() => {
          void connect(false);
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
    await connect(false);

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

  async sendTyping(
    channel: DecryptedChannel,
    target: { chatId: string },
    fetchImpl: typeof fetch = fetch,
  ): Promise<void> {
    const botToken = channel.credentials.botToken?.trim();
    if (!botToken) return;
    await fetchImpl(`${DISCORD_API}/channels/${encodeURIComponent(target.chatId)}/typing`, {
      method: 'POST',
      headers: { Authorization: `Bot ${botToken}` },
    }).catch(() => {});
  },

  async sendMessage(
    channel: DecryptedChannel,
    message: OutboundChannelMessage,
    fetchImpl: typeof fetch = fetch,
  ): Promise<{ messageId?: string }> {
    const interactionToken = typeof message.contextMeta?.interactionToken === 'string'
      ? message.contextMeta.interactionToken
      : undefined;
    const applicationId = typeof message.contextMeta?.applicationId === 'string'
      ? message.contextMeta.applicationId
      : channel.credentials.applicationId;

    const { embeds, components } = buildDiscordMessagePayload(message);

    if (interactionToken && applicationId) {
      const res = await fetchImpl(
        `${DISCORD_API}/webhooks/${encodeURIComponent(applicationId)}/${encodeURIComponent(interactionToken)}/messages/@original`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            content: message.text.slice(0, 2000),
            ...(embeds ? { embeds } : {}),
            ...(components ? { components } : {}),
          }),
        },
      );
      if (!res.ok) {
        throw new Error(`Discord interaction reply failed (${res.status})`);
      }
      const data = (await res.json().catch(() => ({}))) as { id?: string };
      return { messageId: data.id };
    }

    const botToken = channel.credentials.botToken?.trim();
    if (!botToken) throw new Error('Discord Bot Token is required to send messages.');

    const chunks = chunkChannelText(message.text, 2000);
    if (chunks.length === 0) chunks.push(message.title ?? 'Done.');
    let lastId: string | undefined;

    for (let i = 0; i < chunks.length; i += 1) {
      const isLast = i === chunks.length - 1;
      const bodyPayload: Record<string, unknown> = {
        content: chunks[i],
        ...(i === 0 && message.replyToMessageId
          ? { message_reference: { message_id: message.replyToMessageId, fail_if_not_exists: false } }
          : {}),
        ...(isLast && embeds ? { embeds } : {}),
        ...(isLast && components ? { components } : {}),
      };

      const files = isLast ? (message.media ?? []).filter((m) => Boolean(m.bytes)).slice(0, 3) : [];
      let res: Response;
      if (files.length > 0) {
        const form = new FormData();
        form.append('payload_json', JSON.stringify(bodyPayload));
        files.forEach((f, idx) => {
          form.append(`files[${idx}]`, new Blob([new Uint8Array(f.bytes!)], { type: f.mimeType }), f.filename);
        });
        res = await fetchImpl(`${DISCORD_API}/channels/${encodeURIComponent(message.chatId)}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bot ${botToken}` },
          body: form,
        });
      } else {
        res = await fetchImpl(`${DISCORD_API}/channels/${encodeURIComponent(message.chatId)}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bot ${botToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyPayload),
        });
      }
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(err.message || `Discord send failed (${res.status})`);
      }
      const data = (await res.json().catch(() => ({}))) as { id?: string };
      lastId = data.id;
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
    const { embeds, components } = buildDiscordMessagePayload(message);
    const bodyPayload: Record<string, unknown> = {
      content: (message.title && !embeds ? `**${message.title}**\n\n${message.text}` : message.text).slice(0, 2000),
      ...(embeds ? { embeds } : {}),
      ...(components ? { components } : {}),
    };
    const files = (message.media ?? []).filter((m) => Boolean(m.bytes)).slice(0, 3);
    let res: Response;
    if (files.length > 0) {
      const form = new FormData();
      form.append('payload_json', JSON.stringify(bodyPayload));
      files.forEach((f, idx) => {
        form.append(`files[${idx}]`, new Blob([new Uint8Array(f.bytes!)], { type: f.mimeType }), f.filename);
      });
      res = await fetchImpl(`${DISCORD_API}/channels/${encodeURIComponent(message.chatId)}/messages/${encodeURIComponent(messageId)}`, {
        method: 'PATCH',
        headers: { Authorization: `Bot ${botToken}` },
        body: form,
      });
    } else {
      res = await fetchImpl(`${DISCORD_API}/channels/${encodeURIComponent(message.chatId)}/messages/${encodeURIComponent(messageId)}`, {
        method: 'PATCH',
        headers: { Authorization: `Bot ${botToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload),
      });
    }
    if (!res.ok) {
      throw new Error(`Discord edit failed (${res.status})`);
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
    const glyph = emoji === 'working' ? '👀' : emoji === 'waiting' ? '🤔' : emoji === 'done' ? '✅' : '⚠️';
    try {
      const res = await fetchImpl(
        `${DISCORD_API}/channels/${encodeURIComponent(target.chatId)}/messages/${encodeURIComponent(target.messageId)}/reactions/${encodeURIComponent(glyph)}/@me`,
        {
          method: 'PUT',
          headers: { Authorization: `Bot ${botToken}` },
        },
      );
      return res.ok ? { emoji: glyph } : null;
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
    const botToken = channel.credentials.botToken?.trim();
    if (!botToken) return;
    await fetchImpl(
      `${DISCORD_API}/channels/${encodeURIComponent(target.chatId)}/messages/${encodeURIComponent(target.messageId)}/reactions/${encodeURIComponent(handle.emoji)}/@me`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bot ${botToken}` },
      },
    ).catch(() => {});
  },
};
