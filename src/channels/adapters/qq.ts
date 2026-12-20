import { chunkChannelText, type ChannelBotIdentity, type ChannelTestResult } from '../../../shared/channels.ts';
import { OPENDESIGN_BRAND } from '../brand.ts';
import { signQqWebhookChallenge, verifyQqEd25519 } from '../crypto.ts';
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

const QQ_TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
// PUBLIC_GUILD_MESSAGES (1<<30) | GROUP_AND_C2C_EVENT (1<<25) | DIRECT_MESSAGE (1<<12)
const QQ_GATEWAY_INTENTS = (1 << 30) | (1 << 25) | (1 << 12);

const qqTokenCache = new Map<string, { token: string; expiresAt: number }>();

export function qqApiBase(sandbox?: boolean): string {
  return sandbox ? 'https://sandbox.api.sgroup.qq.com' : 'https://api.sgroup.qq.com';
}

export function clearQqTokenCache(): void {
  qqTokenCache.clear();
}

export async function getQqAccessToken(
  channel: DecryptedChannel,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const appId = channel.credentials.appId?.trim();
  const appSecret = channel.credentials.appSecret?.trim();
  if (!appId || !appSecret) {
    throw new Error('QQ App ID and App Secret are required.');
  }
  const cached = qqTokenCache.get(appId);
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return cached.token;
  }
  const res = await fetchImpl(QQ_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId, clientSecret: appSecret }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: string | number;
    message?: string;
  };
  if (!res.ok || !data.access_token) {
    throw new Error(data.message || `QQ auth failed (${res.status})`);
  }
  const ttlSec = Math.max(120, Number(data.expires_in ?? 7200));
  if (qqTokenCache.size >= 256) {
    const firstKey = qqTokenCache.keys().next().value;
    if (firstKey) qqTokenCache.delete(firstKey);
  }
  qqTokenCache.set(appId, { token: data.access_token, expiresAt: Date.now() + ttlSec * 1000 });
  return data.access_token;
}

function parseQqDispatchEvent(
  channel: DecryptedChannel,
  eventType: string,
  d: Record<string, unknown>,
): InboundChannelEvent | null {
  const contentRaw = typeof d.content === 'string' ? d.content : '';
  const text = contentRaw.replace(/<@!\d+>/g, '').trim();
  const msgId = typeof d.id === 'string' ? d.id : String(Date.now());
  if (!text) return null;

  if (eventType === 'C2C_MESSAGE_CREATE') {
    const author = d.author as { user_openid?: string; id?: string } | undefined;
    const openid = author?.user_openid || author?.id || '';
    if (!openid) return null;
    return {
      channelId: channel.id,
      platform: 'qq',
      eventId: msgId,
      chatId: openid,
      threadKey: `c2c:${openid}`,
      messageId: msgId,
      senderId: openid,
      chatType: 'dm',
      isMentioned: true,
      text,
      contextMeta: { qqScene: 'c2c', msgId },
    };
  }

  if (eventType === 'GROUP_AT_MESSAGE_CREATE') {
    const groupOpenid = typeof d.group_openid === 'string' ? d.group_openid : '';
    const author = d.author as { member_openid?: string; id?: string } | undefined;
    if (!groupOpenid) return null;
    return {
      channelId: channel.id,
      platform: 'qq',
      eventId: msgId,
      chatId: groupOpenid,
      threadKey: `group:${groupOpenid}`,
      messageId: msgId,
      senderId: author?.member_openid || author?.id || 'unknown',
      chatType: 'group',
      isMentioned: true,
      text,
      contextMeta: { qqScene: 'group', msgId },
    };
  }

  if (eventType === 'AT_MESSAGE_CREATE' || eventType === 'DIRECT_MESSAGE_CREATE') {
    const qqChannelId = typeof d.channel_id === 'string' ? d.channel_id : '';
    const guildId = typeof d.guild_id === 'string' ? d.guild_id : '';
    const author = d.author as { id?: string; username?: string } | undefined;
    if (!qqChannelId) return null;
    const isDm = eventType === 'DIRECT_MESSAGE_CREATE';
    return {
      channelId: channel.id,
      platform: 'qq',
      eventId: msgId,
      chatId: isDm && guildId ? guildId : qqChannelId,
      threadKey: isDm ? `dms:${guildId || qqChannelId}` : `guild:${qqChannelId}`,
      messageId: msgId,
      senderId: author?.id || 'unknown',
      senderName: author?.username,
      chatType: isDm ? 'dm' : 'group',
      isMentioned: true,
      text,
      contextMeta: { qqScene: isDm ? 'dms' : 'guild', msgId, qqChannelId, guildId },
    };
  }

  return null;
}

export function formatQqOutboundText(message: OutboundChannelMessage): string {
  const hasMetadata = Boolean(
    message.title?.trim()
    || message.subtitle?.trim()
    || message.footer?.trim()
    || (message.links && message.links.length > 0)
    || (message.actions && message.actions.length > 0)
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

  const safeLinks = (message.links ?? []).filter((l) => /^https?:\/\//i.test(l.url) && !body.includes(l.url));
  if (safeLinks.length > 0) {
    const heading = isZh ? '🔗 相关链接' : '🔗 Links';
    sections.push([heading, ...safeLinks.map((l) => `• ${l.label}: ${l.url}`)].join('\n'));
  }

  if (message.actions && message.actions.length > 0) {
    const kinds = new Set(message.actions.map((a) => a.kind));
    const lowerBody = body.toLowerCase();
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
    sections.push(`💬 ${message.footer.trim()}`);
  }

  if (message.brandPortals && message.brandPortals.length > 0) {
    const shown = new Set(safeLinks.map((l) => l.url));
    const isCanonical = (url: string) =>
      /^https:\/\/(?:apps\.open-design\.ai|open-design\.ai|github\.com\/nexu-io\/|discord\.com\/)/i.test(url);
    const uniquePortals = message.brandPortals.filter((p) => {
      if (!/^https?:\/\//i.test(p.url)) return false;
      if (body.includes(p.url) || shown.has(p.url)) return false;
      shown.add(p.url);
      return true;
    });
    const preferred = [
      ...uniquePortals.filter((p) => isCanonical(p.url)),
      ...uniquePortals.filter((p) => !isCanonical(p.url) && p.url.startsWith('https://')),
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

export const qqAdapter: ChannelAdapter = {
  platform: 'qq',

  async testConnection(channel: DecryptedChannel, fetchImpl: typeof fetch = fetch): Promise<ChannelTestResult> {
    try {
      const token = await getQqAccessToken(channel, fetchImpl);
      const base = qqApiBase(channel.config.sandbox);
      const res = await fetchImpl(`${base}/gateway`, {
        headers: { Authorization: `QQBot ${token}` },
      });
      const data = (await res.json().catch(() => ({}))) as { url?: string; message?: string };
      if (!res.ok || !data.url) {
        return { ok: false, error: data.message || `QQ gateway check failed (${res.status})` };
      }
      const botIdentity: ChannelBotIdentity = {
        botId: channel.credentials.appId,
        botName: channel.name || `QQ Bot (${channel.credentials.appId})`,
      };
      return { ok: true, botIdentity, message: 'QQ Bot credentials and gateway verified.' };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'QQ connection failed.' };
    }
  },

  async handleWebhook(
    channel: DecryptedChannel,
    req: WebhookHttpInput,
    callbacks: AdapterInboundCallbacks,
  ): Promise<WebhookHttpOutput> {
    const appSecret = channel.credentials.appSecret?.trim();
    if (!appSecret) {
      return { status: 401, body: JSON.stringify({ error: 'QQ App Secret is not configured.' }) };
    }
    let payload: { op?: number; t?: string; d?: Record<string, unknown> };
    try {
      payload = JSON.parse(req.rawBody) as typeof payload;
    } catch {
      return { status: 400, body: JSON.stringify({ error: 'Invalid JSON payload' }) };
    }

    // Op 13 Callback URL Validation Challenge
    if (payload.op === 13 && payload.d) {
      const plainToken = typeof payload.d.plain_token === 'string' ? payload.d.plain_token : '';
      const eventTs = typeof payload.d.event_ts === 'string' ? payload.d.event_ts : '';
      if (!plainToken || !eventTs) {
        return { status: 400, body: JSON.stringify({ error: 'Missing challenge fields' }) };
      }
      const signature = signQqWebhookChallenge(appSecret, eventTs, plainToken);
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plain_token: plainToken, signature }),
      };
    }

    const lowerHeaders = Object.fromEntries(
      Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const sig = lowerHeaders['x-signature-ed25519'] ?? '';
    const ts = lowerHeaders['x-signature-timestamp'] ?? '';
    if (!verifyQqEd25519(appSecret, ts, req.rawBody, sig)) {
      return { status: 401, body: JSON.stringify({ error: 'Invalid QQ Ed25519 signature' }) };
    }

    if (payload.op === 0 && payload.t && payload.d) {
      const inbound = parseQqDispatchEvent(channel, payload.t, payload.d);
      if (inbound) {
        void callbacks.onInbound(inbound).catch(() => {});
      }
    }
    return { status: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op: 12 }) };
  },

  async startTransport(
    channel: DecryptedChannel,
    callbacks: AdapterInboundCallbacks,
    options?: AdapterRuntimeOptions,
  ): Promise<ActiveChannelTransport> {
    const fetchImpl = options?.fetchImpl ?? fetch;
    let stopped = false;
    let activeWs: WebSocket | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 2000;
    let seq: number | null = null;
    let sessionId: string | null = null;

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
        const token = await getQqAccessToken(channel, fetchImpl);
        const base = qqApiBase(channel.config.sandbox);
        const gwRes = await fetchImpl(`${base}/gateway`, {
          headers: { Authorization: `QQBot ${token}` },
        });
        const gwData = (await gwRes.json().catch(() => ({}))) as { url?: string; message?: string };
        if (!gwRes.ok || !gwData.url) {
          throw new Error(gwData.message || `QQ gateway lookup failed (${gwRes.status})`);
        }
        if (stopped || options?.signal?.aborted) return;

        const ws = new WebSocket(gwData.url);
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
            const intervalMs = Math.max(10_000, Number(payload.d?.heartbeat_interval ?? 41_250));
            if (heartbeatTimer) clearInterval(heartbeatTimer);
            heartbeatTimer = setInterval(() => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ op: 1, d: seq }));
              }
            }, intervalMs);
            if (typeof (heartbeatTimer as unknown as { unref?: () => void }).unref === 'function') {
              (heartbeatTimer as unknown as { unref: () => void }).unref();
            }
            if (useResume && sessionId && seq !== null) {
              ws.send(JSON.stringify({ op: 6, d: { token: `QQBot ${token}`, session_id: sessionId, seq } }));
            } else {
              ws.send(JSON.stringify({
                op: 2,
                d: {
                  token: `QQBot ${token}`,
                  intents: QQ_GATEWAY_INTENTS,
                  shard: [0, 1],
                  properties: { $os: 'linux', $browser: 'openmotion', $device: 'openmotion' },
                },
              }));
            }
          } else if (payload.op === 7 || payload.op === 9) {
            if (payload.op === 9) {
              sessionId = null;
              seq = null;
            }
            try { ws.close(); } catch { /* noop */ }
          } else if (payload.op === 0 && payload.t === 'READY' && payload.d) {
            backoffMs = 2000;
            sessionId = typeof payload.d.session_id === 'string' ? payload.d.session_id : null;
            const user = payload.d.user as { id?: string; username?: string } | undefined;
            void callbacks.onStatus?.('connected', null, user ? {
              botId: user.id ?? channel.credentials.appId,
              botUsername: user.username,
              botName: user.username,
            } : undefined);
          } else if (payload.op === 0 && payload.t && payload.d) {
            const inbound = parseQqDispatchEvent(channel, payload.t, payload.d);
            if (inbound) {
              void callbacks.onInbound(inbound).catch(() => {});
            }
          }
        });

        ws.addEventListener('close', () => {
          clearTimers();
          if (stopped || options?.signal?.aborted) return;
          void callbacks.onStatus?.('connecting', 'QQ WebSocket closed; reconnecting...');
          const canResume = Boolean(sessionId && seq !== null);
          reconnectTimer = setTimeout(() => {
            void connect(canResume);
          }, backoffMs);
          backoffMs = Math.min(60_000, backoffMs * 2);
        });

        ws.addEventListener('error', () => {
          void callbacks.onStatus?.('error', 'QQ WebSocket error');
        });
      } catch (error) {
        clearTimers();
        if (stopped || options?.signal?.aborted) return;
        await callbacks.onStatus?.('error', error instanceof Error ? error.message : 'QQ WebSocket failed');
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

  async sendMessage(
    channel: DecryptedChannel,
    message: OutboundChannelMessage,
    fetchImpl: typeof fetch = fetch,
  ): Promise<{ messageId?: string }> {
    const token = await getQqAccessToken(channel, fetchImpl);
    const base = qqApiBase(channel.config.sandbox);
    const scene = typeof message.contextMeta?.qqScene === 'string' ? message.contextMeta.qqScene : 'c2c';
    const msgId = (typeof message.contextMeta?.msgId === 'string' ? message.contextMeta.msgId : undefined)
      ?? message.replyToMessageId;

    const chunks = chunkChannelText(formatQqOutboundText(message), 2000);
    if (chunks.length === 0) return {};

    const endpoint = scene === 'group'
      ? `${base}/v2/groups/${encodeURIComponent(message.chatId)}/messages`
      : scene === 'guild'
        ? `${base}/channels/${encodeURIComponent(message.chatId)}/messages`
        : scene === 'dms'
          ? `${base}/dms/${encodeURIComponent(message.chatId)}/messages`
          : `${base}/v2/users/${encodeURIComponent(message.chatId)}/messages`;

    let lastId: string | undefined;
    for (let i = 0; i < chunks.length; i += 1) {
      const bodyPayload: Record<string, unknown> = scene === 'guild' || scene === 'dms'
        ? { content: chunks[i], ...(msgId ? { msg_id: msgId } : {}) }
        : {
            content: chunks[i],
            msg_type: 0,
            ...(msgId ? { msg_id: msgId, msg_seq: i + 1 } : {}),
          };
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `QQBot ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyPayload),
      });
      const data = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
      if (!res.ok) {
        throw new Error(data.message || `QQ send failed (${res.status})`);
      }
      lastId = data.id;
    }
    return { messageId: lastId };
  },
};
