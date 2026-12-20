import { randomBytes } from 'node:crypto';
import qrcodeGenerator from 'qrcode-generator';
import { chunkChannelText, type ChannelBotIdentity, type ChannelTestResult } from '../../../shared/channels.ts';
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
const WECOM_API_BASE = 'https://qyapi.weixin.qq.com';

const wecomTokenCache = new Map<string, { token: string; expiresAt: number }>();

export function randomWechatUinHeader(): string {
  const value = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(value), 'utf8').toString('base64');
}

function ilinkBaseUrl(channel?: Pick<DecryptedChannel, 'config'>): string {
  return (channel?.config.ilinkBaseUrl || DEFAULT_ILINK_BASE_URL).replace(/\/+$/, '');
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
  const base = baseUrl.replace(/\/+$/, '');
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
  const base = baseUrl.replace(/\/+$/, '');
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
  return {
    status,
    ...(data.bot_token ? { botToken: data.bot_token } : {}),
    ...(data.ilink_bot_id ? { ilinkBotId: data.ilink_bot_id } : {}),
    ...(data.ilink_user_id ? { ilinkUserId: data.ilink_user_id } : {}),
    ...(data.baseurl ? { baseUrl: data.baseurl.replace(/\/+$/, '') } : {}),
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

function formatMessageWithLinks(message: OutboundChannelMessage): string {
  const lines: string[] = [];
  if (message.title) lines.push(message.title);
  if (message.text) lines.push(message.text);
  if (message.links && message.links.length > 0) {
    lines.push('');
    for (const link of message.links) {
      lines.push(`${link.label}: ${link.url}`);
    }
  }
  return lines.join('\n').trim();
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
        body: JSON.stringify({ get_updates_buf: '' }),
        signal: controller.signal,
      });
      if (res.status === 401 || res.status === 403) {
        return { ok: false, error: 'WeChat bot token expired or invalid. Please re-scan the QR code.' };
      }
      const data = (await res.json().catch(() => ({}))) as { ret?: number; errcode?: number; errmsg?: string };
      if (data.errcode === -14) {
        return { ok: false, error: 'WeChat session expired. Please re-scan the QR code.' };
      }
      return {
        ok: true,
        botIdentity: {
          botId: channel.credentials.ilinkBotId,
          botName: channel.name || 'WeChat Bot',
        },
        message: 'WeChat iLink connection is active.',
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
          message: 'WeChat iLink endpoint is reachable.',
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
    let stopped = false;
    let cursor = '';
    let backoffMs = 1500;
    const abortController = new AbortController();
    const onParentAbort = () => {
      stopped = true;
      abortController.abort();
    };
    options?.signal?.addEventListener('abort', onParentAbort, { once: true });

    const loop = async () => {
      await callbacks.onStatus?.('connected', null, {
        botId: channel.credentials.ilinkBotId,
        botName: channel.name || 'WeChat Bot',
      });
      while (!stopped && !abortController.signal.aborted) {
        try {
          const res = await fetchImpl(`${base}/ilink/bot/getupdates`, {
            method: 'POST',
            headers: ilinkHeaders(botToken),
            body: JSON.stringify({ get_updates_buf: cursor }),
            signal: abortController.signal,
          });
          if (res.status === 401 || res.status === 403) {
            await callbacks.onStatus?.('error', 'WeChat login expired. Please re-scan the QR code.');
            return;
          }
          if (!res.ok) {
            throw new Error(`WeChat getupdates failed (${res.status})`);
          }
          const data = (await res.json().catch(() => ({}))) as {
            ret?: number;
            errcode?: number;
            errmsg?: string;
            get_updates_buf?: string;
            msgs?: Array<Record<string, unknown>>;
          };
          if (data.errcode === -14) {
            await callbacks.onStatus?.('error', 'WeChat session expired. Please re-scan the QR code.');
            return;
          }
          if (typeof data.get_updates_buf === 'string') {
            cursor = data.get_updates_buf;
          }
          backoffMs = 1500;
          const msgs = Array.isArray(data.msgs) ? data.msgs : [];
          for (const msg of msgs) {
            const fromUser = typeof msg.from_user_id === 'string' ? msg.from_user_id : '';
            const contextToken = typeof msg.context_token === 'string' ? msg.context_token : undefined;
            const msgId = String(msg.message_id ?? msg.seq ?? `${fromUser}:${Date.now()}`);
            const text = extractIlinkMessageText(msg);
            if (!fromUser || !text) continue;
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
              ...(contextToken ? { contextMeta: { contextToken } } : {}),
            };
            void callbacks.onInbound(inbound).catch(() => {});
          }
        } catch (error) {
          if (stopped || abortController.signal.aborted) break;
          await callbacks.onStatus?.('error', error instanceof Error ? error.message : 'WeChat polling error');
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

  async sendMessage(
    channel: DecryptedChannel,
    message: OutboundChannelMessage,
    fetchImpl: typeof fetch = fetch,
  ): Promise<{ messageId?: string }> {
    const formatted = formatMessageWithLinks(message);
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
    const contextToken = typeof message.contextMeta?.contextToken === 'string'
      ? message.contextMeta.contextToken
      : '';
    if (!contextToken) {
      throw new Error('WeChat iLink reply requires a context_token from an inbound message.');
    }
    const base = ilinkBaseUrl(channel);
    let lastId: string | undefined;
    for (const chunk of chunks) {
      const clientId = `om_${randomBytes(8).toString('hex')}`;
      const res = await fetchImpl(`${base}/ilink/bot/sendmessage`, {
        method: 'POST',
        headers: ilinkHeaders(botToken),
        body: JSON.stringify({
          context_token: contextToken,
          to_user_id: message.chatId,
          client_id: clientId,
          text: chunk,
        }),
      });
      if (!res.ok) {
        throw new Error(`WeChat sendmessage failed (${res.status})`);
      }
      lastId = clientId;
    }
    return { messageId: lastId };
  },
};
