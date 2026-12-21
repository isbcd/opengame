/**
 * Protocol-level tri-platform Channel Simulators (Feishu / Discord / Slack) for cloud-native E2E testing.
 *
 * Zero third-party WS/HTTP dependencies: includes a compliant RFC 6455 WebSocket server
 * over `node:http` and reuses repository-native `src/channels/codecs/feishu-pbbp2.ts`.
 */

import {
  createCipheriv,
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  type KeyObject,
} from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import {
  decodePbbp2Frame,
  encodePbbp2Frame,
  getPbbp2Header,
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  type Pbbp2Frame,
} from '../../src/channels/codecs/feishu-pbbp2.ts';

// ---------------------------------------------------------------------------
// Minimal Zero-Dependency RFC 6455 WebSocket Server
// ---------------------------------------------------------------------------

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface SimWsConnection {
  readonly id: string;
  readonly url: string;
  readonly isOpen: boolean;
  sendText(text: string): void;
  sendBinary(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  onMessage(handler: (data: string | Uint8Array) => void): void;
  onClose(handler: () => void): void;
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function attachSimWsConnection(socket: Socket, reqUrl: string): SimWsConnection {
  const id = randomUUID().slice(0, 8);
  let open = true;
  let buffer = Buffer.alloc(0);
  let fragmentedOpcode: number | null = null;
  let fragmentedChunks: Buffer[] = [];
  const messageHandlers = new Set<(data: string | Uint8Array) => void>();
  const closeHandlers = new Set<() => void>();

  const emitClose = () => {
    if (!open) return;
    open = false;
    for (const h of closeHandlers) h();
  };

  const writeRaw = (frame: Buffer) => {
    if (!open || socket.destroyed) return;
    try {
      socket.write(frame);
    } catch {
      emitClose();
    }
  };

  const processBuffer = () => {
    while (buffer.length >= 2) {
      const b0 = buffer[0]!;
      const b1 = buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < offset + 2) return;
        payloadLen = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (buffer.length < offset + 8) return;
        const bigLen = buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(64 * 1024 * 1024)) {
          socket.destroy();
          return;
        }
        payloadLen = Number(bigLen);
        offset += 8;
      }

      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) return;

      const maskKey = masked ? buffer.subarray(offset, offset + 4) : null;
      offset += maskLen;

      const rawPayload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
      buffer = buffer.subarray(offset + payloadLen);

      if (maskKey) {
        for (let i = 0; i < rawPayload.length; i += 1) {
          rawPayload[i] = rawPayload[i]! ^ maskKey[i % 4]!;
        }
      }

      if (opcode === 0x8) {
        // Close frame
        if (open) {
          writeRaw(encodeWsFrame(0x8, rawPayload.subarray(0, 2)));
          socket.end();
          emitClose();
        }
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        writeRaw(encodeWsFrame(0x0a, rawPayload));
        continue;
      }
      if (opcode === 0x0a) {
        // Pong
        continue;
      }

      let finalOpcode = opcode;
      let finalPayload = rawPayload;

      if (opcode === 0x0) {
        if (fragmentedOpcode === null) continue;
        fragmentedChunks.push(rawPayload);
        if (!fin) continue;
        finalOpcode = fragmentedOpcode;
        finalPayload = Buffer.concat(fragmentedChunks);
        fragmentedOpcode = null;
        fragmentedChunks = [];
      } else if (!fin) {
        fragmentedOpcode = opcode;
        fragmentedChunks = [rawPayload];
        continue;
      }

      if (finalOpcode === 0x1) {
        const text = finalPayload.toString('utf8');
        for (const h of messageHandlers) h(text);
      } else if (finalOpcode === 0x2) {
        const bytes = new Uint8Array(finalPayload);
        for (const h of messageHandlers) h(bytes);
      }
    }
  };

  socket.on('data', (chunk) => {
    buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
    processBuffer();
  });
  socket.on('close', emitClose);
  socket.on('error', emitClose);

  return {
    id,
    url: reqUrl,
    get isOpen() {
      return open && !socket.destroyed;
    },
    sendText(text: string) {
      writeRaw(encodeWsFrame(0x1, Buffer.from(text, 'utf8')));
    },
    sendBinary(data: Uint8Array) {
      writeRaw(encodeWsFrame(0x2, Buffer.from(data)));
    },
    close(code = 1000, reason = '') {
      if (!open) return;
      const reasonBuf = Buffer.from(reason, 'utf8');
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      writeRaw(encodeWsFrame(0x8, payload));
      socket.end();
      emitClose();
    },
    terminate() {
      open = false;
      socket.destroy();
      for (const h of closeHandlers) h();
    },
    onMessage(handler) {
      messageHandlers.add(handler);
    },
    onClose(handler) {
      closeHandlers.add(handler);
    },
  };
}

function handleWsUpgrade(
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
  onConnection: (conn: SimWsConnection) => void,
): void {
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || !key) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }
  const accept = createHash('sha1').update(`${key}${WS_MAGIC_GUID}`).digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'),
  );
  const conn = attachSimWsConnection(socket, req.url ?? '/');
  onConnection(conn);
  if (head.length > 0) {
    socket.emit('data', head);
  }
}

async function readBodyText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, headers?: Record<string, string>): void {
  const raw = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(raw)),
    ...headers,
  });
  res.end(raw);
}

function createRewritingFetch(rewriteRules: ReadonlyArray<{ from: string; to: string }>): typeof fetch {
  return (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    let targetUrl = rawUrl;
    for (const rule of rewriteRules) {
      if (targetUrl.startsWith(rule.from)) {
        targetUrl = `${rule.to}${targetUrl.slice(rule.from.length)}`;
        break;
      }
    }
    if (typeof input === 'string' || input instanceof URL) {
      return fetch(targetUrl, init);
    }
    const cloned = new Request(targetUrl, input);
    return fetch(cloned, init);
  };
}

// ---------------------------------------------------------------------------
// Shared Webhook Mode Type
// ---------------------------------------------------------------------------

export type WebhookSignatureMode = 'valid' | 'bad_signature' | 'expired_replay';

export interface BuiltSignedWebhook {
  rawBody: string;
  headers: Record<string, string>;
  timestampSec: number;
}

// ---------------------------------------------------------------------------
// 1. Feishu / Lark Simulator
// ---------------------------------------------------------------------------

export interface FeishuAckRecord {
  seqId: string;
  eventId: string;
  frameType: string;
  sentAtMs: number;
  ackedAtMs: number;
  ackLatencyMs: number;
  within3s: boolean;
  ackPayload: unknown;
}

export interface FeishuRecordedApiCall {
  method: string;
  path: string;
  query: string;
  body: unknown;
  statusCode: number;
  timestamp: string;
}

export interface FeishuSimulator {
  readonly port: number;
  readonly httpBaseUrl: string;
  readonly wsUrl: string;
  readonly botOpenId: string;
  createRoutedFetch(): typeof fetch;
  waitForWsConnection(timeoutMs?: number): Promise<void>;
  pushMessageEvent(opts: {
    chatId: string;
    senderOpenId: string;
    text: string;
    chatType?: 'p2p' | 'group';
    mentionBot?: boolean;
    eventId?: string;
    messageId?: string;
    rootId?: string;
  }): { seqId: bigint; eventId: string; messageId: string };
  pushCardAction(opts: {
    chatId: string;
    operatorOpenId: string;
    kind: 'approve' | 'reject' | 'deploy';
    targetId?: string;
    eventId?: string;
    messageId?: string;
  }): { seqId: bigint; eventId: string };
  pushNonTextEvent(opts: {
    chatId: string;
    senderOpenId: string;
    messageType: 'image' | 'file';
    chatType?: 'p2p' | 'group';
    imageKey?: string;
    fileKey?: string;
    fileName?: string;
    eventId?: string;
    messageId?: string;
  }): { seqId: bigint; eventId: string; messageId: string };
  waitForAck(seqId: bigint, timeoutMs?: number): Promise<FeishuAckRecord>;
  getAcks(): FeishuAckRecord[];
  getControlPings(): number;
  getApiCalls(): FeishuRecordedApiCall[];
  injectCardError230099(count?: number, errCode?: number): void;
  injectRateLimit429(count?: number, retryAfterSec?: number): void;
  dropWsConnection(): void;
  reset(): void;
  close(): Promise<void>;
}

export function encryptFeishuPayload(encryptKey: string, plaintextJson: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const encrypted = Buffer.concat([cipher.update(Buffer.from(plaintextJson, 'utf8')), cipher.final()]);
  return Buffer.concat([iv, encrypted]).toString('base64');
}

export function buildFeishuSignedWebhook(opts: {
  encryptKey: string;
  payload: Record<string, unknown>;
  encrypt?: boolean;
  mode?: WebhookSignatureMode;
  timestampSec?: number;
  nonce?: string;
}): BuiltSignedWebhook {
  const mode = opts.mode ?? 'valid';
  const nowSec = Math.floor(Date.now() / 1000);
  const timestampSec = opts.timestampSec ?? (mode === 'expired_replay' ? nowSec - 600 : nowSec);
  const nonce = opts.nonce ?? randomBytes(8).toString('hex');
  const rawBody = opts.encrypt
    ? JSON.stringify({ encrypt: encryptFeishuPayload(opts.encryptKey, JSON.stringify(opts.payload)) })
    : JSON.stringify(opts.payload);

  const validSig = createHash('sha256')
    .update(`${timestampSec}${nonce}${opts.encryptKey}${rawBody}`, 'utf8')
    .digest('hex');
  const signature = mode === 'bad_signature'
    ? `${validSig.slice(0, -2)}${validSig.endsWith('00') ? 'ff' : '00'}`
    : validSig;

  return {
    rawBody,
    timestampSec,
    headers: {
      'content-type': 'application/json',
      'x-lark-request-timestamp': String(timestampSec),
      'x-lark-request-nonce': nonce,
      'x-lark-signature': signature,
    },
  };
}

export async function createFeishuSimulator(options?: {
  port?: number;
  botOpenId?: string;
  pingIntervalSec?: number;
}): Promise<FeishuSimulator> {
  const host = '127.0.0.1';
  const botOpenId = options?.botOpenId ?? 'ou_sim_feishu_bot';
  const pingIntervalSec = options?.pingIntervalSec ?? 15;

  const connections = new Set<SimWsConnection>();
  const connWaiters: Array<() => void> = [];
  const apiCalls: FeishuRecordedApiCall[] = [];
  const acks: FeishuAckRecord[] = [];
  const pendingSent = new Map<string, { eventId: string; frameType: string; sentAtMs: number }>();
  const ackWaiters = new Map<string, Array<(rec: FeishuAckRecord) => void>>();

  let seqCounter = 1n;
  let controlPings = 0;
  let cardErrorRemaining = 0;
  let cardErrorCode = 230099;
  let rateLimitRemaining = 0;
  let rateLimitRetryAfterSec = 1;
  let msgCounter = 1;

  const server = http.createServer((req, res) => {
    void (async () => {
      const parsed = new URL(req.url ?? '/', `http://${host}`);
      const method = (req.method ?? 'GET').toUpperCase();
      const rawBody = await readBodyText(req);
      let parsedBody: unknown = rawBody;
      try {
        parsedBody = rawBody ? (JSON.parse(rawBody) as unknown) : null;
      } catch {
        // Keep rawBody (e.g. multipart form data)
      }

      const record = (statusCode: number) => {
        apiCalls.push({
          method,
          path: parsed.pathname,
          query: parsed.search,
          body: parsedBody,
          statusCode,
          timestamp: new Date().toISOString(),
        });
      };

      // Injected 429 rate limit on Open API endpoints (excluding WS endpoint lookup unless desired)
      if (rateLimitRemaining > 0 && parsed.pathname.startsWith('/open-apis/im/')) {
        rateLimitRemaining -= 1;
        record(429);
        sendJson(
          res,
          429,
          { code: 99991400, msg: 'Rate limited by Feishu simulator' },
          { 'retry-after': String(rateLimitRetryAfterSec) },
        );
        return;
      }

      if (method === 'POST' && parsed.pathname === '/callback/ws/endpoint') {
        record(200);
        const addr = server.address() as AddressInfo;
        sendJson(res, 200, {
          code: 0,
          msg: 'ok',
          data: {
            URL: `ws://${host}:${addr.port}/ws/feishu?service_id=1`,
            ClientConfig: {
              PingInterval: pingIntervalSec,
              ReconnectInterval: 1,
            },
          },
        });
        return;
      }

      if (method === 'POST' && parsed.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        record(200);
        sendJson(res, 200, {
          code: 0,
          msg: 'ok',
          tenant_access_token: 't-sim-feishu-token',
          expire: 7200,
        });
        return;
      }

      if (method === 'GET' && parsed.pathname === '/open-apis/bot/v3/info') {
        record(200);
        sendJson(res, 200, {
          code: 0,
          msg: 'ok',
          bot: { app_name: 'Odi Feishu Sim Bot', open_id: botOpenId },
        });
        return;
      }

      const isSendOrReply =
        method === 'POST'
        && (parsed.pathname === '/open-apis/im/v1/messages'
          || /^\/open-apis\/im\/v1\/messages\/[^/]+\/reply$/.test(parsed.pathname));
      const isPatch = method === 'PATCH' && /^\/open-apis\/im\/v1\/messages\/[^/]+$/.test(parsed.pathname);

      if (isSendOrReply || isPatch) {
        const bodyRec = parsedBody && typeof parsedBody === 'object' ? (parsedBody as Record<string, unknown>) : {};
        const isInteractiveCard = isPatch || bodyRec.msg_type === 'interactive';
        if (isInteractiveCard && cardErrorRemaining > 0) {
          cardErrorRemaining -= 1;
          record(200);
          sendJson(res, 200, {
            code: cardErrorCode,
            msg: `Feishu card rejected (ErrCode ${cardErrorCode})`,
          });
          return;
        }
        const messageId = `om_sim_${msgCounter++}`;
        record(200);
        sendJson(res, 200, {
          code: 0,
          msg: 'ok',
          data: { message_id: messageId },
        });
        return;
      }

      if (method === 'POST' && parsed.pathname === '/open-apis/im/v1/images') {
        record(200);
        sendJson(res, 200, { code: 0, data: { image_key: `img_sim_${msgCounter++}` } });
        return;
      }

      if (method === 'POST' && parsed.pathname === '/open-apis/im/v1/files') {
        record(200);
        sendJson(res, 200, { code: 0, data: { file_key: `file_sim_${msgCounter++}` } });
        return;
      }

      if (/^\/open-apis\/im\/v1\/messages\/[^/]+\/reactions/.test(parsed.pathname)) {
        record(200);
        sendJson(res, 200, { code: 0, data: { reaction_id: `react_sim_${msgCounter++}` } });
        return;
      }

      record(404);
      sendJson(res, 404, { code: 404, msg: `Unknown Feishu mock path: ${parsed.pathname}` });
    })();
  });

  server.on('upgrade', (req, socket, head) => {
    handleWsUpgrade(req, socket as Socket, head, (conn) => {
      connections.add(conn);
      conn.onClose(() => connections.delete(conn));
      conn.onMessage((msg) => {
        if (!(msg instanceof Uint8Array)) return;
        let frame: Pbbp2Frame;
        try {
          frame = decodePbbp2Frame(msg);
        } catch {
          return;
        }
        if (frame.method === PBBP2_METHOD_CONTROL) {
          const ctrlType = getPbbp2Header(frame, 'type');
          if (ctrlType === 'ping') {
            controlPings += 1;
            const pong = encodePbbp2Frame({
              seqId: frame.seqId,
              logId: frame.logId,
              service: frame.service,
              method: PBBP2_METHOD_CONTROL,
              headers: [{ key: 'type', value: 'pong' }],
            });
            conn.sendBinary(pong);
          }
          return;
        }
        if (frame.method === PBBP2_METHOD_DATA) {
          const seqKey = frame.seqId.toString();
          const sent = pendingSent.get(seqKey);
          const now = Date.now();
          let ackPayload: unknown = null;
          if (frame.payload) {
            try {
              ackPayload = JSON.parse(Buffer.from(frame.payload).toString('utf8'));
            } catch {
              ackPayload = Buffer.from(frame.payload).toString('utf8');
            }
          }
          const rec: FeishuAckRecord = {
            seqId: seqKey,
            eventId: sent?.eventId ?? '',
            frameType: sent?.frameType ?? (getPbbp2Header(frame, 'type') ?? 'event'),
            sentAtMs: sent?.sentAtMs ?? now,
            ackedAtMs: now,
            ackLatencyMs: sent ? Math.max(0, now - sent.sentAtMs) : 0,
            within3s: sent ? now - sent.sentAtMs <= 3000 : true,
            ackPayload,
          };
          acks.push(rec);
          const waiters = ackWaiters.get(seqKey);
          if (waiters) {
            ackWaiters.delete(seqKey);
            for (const w of waiters) w(rec);
          }
        }
      });

      while (connWaiters.length > 0) {
        connWaiters.shift()!();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options?.port ?? 0, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const port = (server.address() as AddressInfo).port;
  const httpBaseUrl = `http://${host}:${port}`;
  const wsUrl = `ws://${host}:${port}/ws/feishu?service_id=1`;

  const pushPbbp2Data = (frameType: 'event' | 'card', eventId: string, payload: Record<string, unknown>): bigint => {
    const conn = [...connections].find((c) => c.isOpen);
    if (!conn) throw new Error('No active Feishu simulator WebSocket client connected');
    const seqId = seqCounter++;
    const sentAtMs = Date.now();
    pendingSent.set(seqId.toString(), { eventId, frameType, sentAtMs });
    const bytes = encodePbbp2Frame({
      seqId,
      logId: seqId,
      service: 1,
      method: PBBP2_METHOD_DATA,
      headers: [
        { key: 'type', value: frameType },
        { key: 'message_id', value: eventId },
      ],
      payloadEncoding: 'utf8',
      payloadType: 'application/json',
      payload: Buffer.from(JSON.stringify(payload), 'utf8'),
    });
    conn.sendBinary(bytes);
    return seqId;
  };

  return {
    port,
    httpBaseUrl,
    wsUrl,
    botOpenId,
    createRoutedFetch() {
      return createRewritingFetch([
        { from: 'https://open.feishu.cn', to: httpBaseUrl },
        { from: 'https://open.larksuite.com', to: httpBaseUrl },
      ]);
    },
    waitForWsConnection(timeoutMs = 5000) {
      if ([...connections].some((c) => c.isOpen)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for Feishu WS client')), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        connWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    pushMessageEvent(opts) {
      const eventId = opts.eventId ?? `evt_feishu_${randomUUID().slice(0, 8)}`;
      const messageId = opts.messageId ?? `om_in_${randomUUID().slice(0, 8)}`;
      const chatType = opts.chatType ?? 'p2p';
      const mentions = opts.mentionBot
        ? [{ key: '@_user_1', name: 'Odi', id: { open_id: botOpenId } }]
        : [];
      const contentText = opts.mentionBot ? `@_user_1 ${opts.text}` : opts.text;
      const payload = {
        schema: '2.0',
        header: {
          event_id: eventId,
          event_type: 'im.message.receive_v1',
          tenant_key: 'tenant_sim_feishu',
        },
        event: {
          sender: {
            sender_type: 'user',
            sender_id: { open_id: opts.senderOpenId },
          },
          message: {
            message_id: messageId,
            chat_id: opts.chatId,
            chat_type: chatType,
            message_type: 'text',
            content: JSON.stringify({ text: contentText }),
            ...(opts.rootId ? { root_id: opts.rootId } : {}),
            ...(mentions.length > 0 ? { mentions } : {}),
          },
        },
      };
      const seqId = pushPbbp2Data('event', eventId, payload);
      return { seqId, eventId, messageId };
    },
    pushCardAction(opts) {
      const eventId = opts.eventId ?? `evt_card_${randomUUID().slice(0, 8)}`;
      const messageId = opts.messageId ?? `om_card_${randomUUID().slice(0, 8)}`;
      const payload = {
        schema: '2.0',
        header: {
          event_id: eventId,
          event_type: 'card.action.trigger',
          tenant_key: 'tenant_sim_feishu',
        },
        event: {
          operator: { open_id: opts.operatorOpenId },
          context: { open_chat_id: opts.chatId, open_message_id: messageId },
          action: {
            value: {
              kind: opts.kind,
              ...(opts.targetId ? { targetId: opts.targetId } : {}),
              chatId: opts.chatId,
            },
          },
        },
      };
      const seqId = pushPbbp2Data('card', eventId, payload);
      return { seqId, eventId };
    },
    pushNonTextEvent(opts) {
      const eventId = opts.eventId ?? `evt_nontext_${randomUUID().slice(0, 8)}`;
      const messageId = opts.messageId ?? `om_nt_${randomUUID().slice(0, 8)}`;
      const content = opts.messageType === 'image'
        ? JSON.stringify({ image_key: opts.imageKey ?? 'img_v3_sim_001' })
        : JSON.stringify({
            file_key: opts.fileKey ?? 'file_v3_sim_001',
            file_name: opts.fileName ?? 'spec.pdf',
          });
      const payload = {
        schema: '2.0',
        header: {
          event_id: eventId,
          event_type: 'im.message.receive_v1',
          tenant_key: 'tenant_sim_feishu',
        },
        event: {
          sender: {
            sender_type: 'user',
            sender_id: { open_id: opts.senderOpenId },
          },
          message: {
            message_id: messageId,
            chat_id: opts.chatId,
            chat_type: opts.chatType ?? 'p2p',
            message_type: opts.messageType,
            content,
          },
        },
      };
      const seqId = pushPbbp2Data('event', eventId, payload);
      return { seqId, eventId, messageId };
    },
    waitForAck(seqId: bigint, timeoutMs = 3000) {
      const key = seqId.toString();
      const existing = acks.find((a) => a.seqId === key);
      if (existing) return Promise.resolve(existing);
      return new Promise<FeishuAckRecord>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for Feishu pbbp2 ACK for seqId=${key}`));
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        const list = ackWaiters.get(key) ?? [];
        list.push((rec) => {
          clearTimeout(timer);
          resolve(rec);
        });
        ackWaiters.set(key, list);
      });
    },
    getAcks: () => acks.map((a) => ({ ...a })),
    getControlPings: () => controlPings,
    getApiCalls: () => apiCalls.map((c) => ({ ...c })),
    injectCardError230099(count = 1, errCode = 230099) {
      cardErrorRemaining = count;
      cardErrorCode = errCode;
    },
    injectRateLimit429(count = 1, retryAfterSec = 1) {
      rateLimitRemaining = count;
      rateLimitRetryAfterSec = retryAfterSec;
    },
    dropWsConnection() {
      for (const conn of [...connections]) conn.terminate();
    },
    reset() {
      apiCalls.length = 0;
      acks.length = 0;
      pendingSent.clear();
      controlPings = 0;
      cardErrorRemaining = 0;
      rateLimitRemaining = 0;
    },
    async close() {
      for (const conn of [...connections]) conn.terminate();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Discord Simulator
// ---------------------------------------------------------------------------

export interface DiscordEd25519Keypair {
  publicKeyHex: string;
  privateKey: KeyObject;
}

export function generateDiscordEd25519Keypair(): DiscordEd25519Keypair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  // Ed25519 SPKI DER prefix is 12 bytes (`302a300506032b6570032100`), followed by 32-byte raw public key.
  const rawPub = spkiDer.subarray(spkiDer.length - 32);
  return {
    publicKeyHex: rawPub.toString('hex'),
    privateKey,
  };
}

export function buildDiscordSignedWebhook(opts: {
  keypair: DiscordEd25519Keypair;
  payload: Record<string, unknown>;
  mode?: WebhookSignatureMode;
  timestampSec?: number;
}): BuiltSignedWebhook & { publicKeyHex: string } {
  const mode = opts.mode ?? 'valid';
  const nowSec = Math.floor(Date.now() / 1000);
  const timestampSec = opts.timestampSec ?? (mode === 'expired_replay' ? nowSec - 600 : nowSec);
  const rawBody = JSON.stringify(opts.payload);
  const msg = Buffer.concat([Buffer.from(String(timestampSec), 'utf8'), Buffer.from(rawBody, 'utf8')]);
  const validSigHex = cryptoSign(null, msg, opts.keypair.privateKey).toString('hex');
  const signatureHex = mode === 'bad_signature'
    ? `${validSigHex.slice(0, -2)}${validSigHex.endsWith('00') ? 'ff' : '00'}`
    : validSigHex;

  return {
    rawBody,
    timestampSec,
    publicKeyHex: opts.keypair.publicKeyHex,
    headers: {
      'content-type': 'application/json',
      'x-signature-ed25519': signatureHex,
      'x-signature-timestamp': String(timestampSec),
    },
  };
}

export interface DiscordRecordedRestCall {
  method: string;
  path: string;
  body: unknown;
  statusCode: number;
  timestamp: string;
}

export interface DiscordSimulator {
  readonly port: number;
  readonly httpBaseUrl: string;
  readonly wsUrl: string;
  readonly botUserId: string;
  readonly keypair: DiscordEd25519Keypair;
  createRoutedFetch(): typeof fetch;
  waitForIdentify(timeoutMs?: number): Promise<Record<string, unknown>>;
  pushMessageCreate(opts: {
    channelId: string;
    authorId: string;
    authorUsername?: string;
    content: string;
    guildId?: string;
    mentionBot?: boolean;
    authorIsBot?: boolean;
    messageId?: string;
    attachments?: Array<{ filename: string; content_type: string; url: string }>;
  }): { seq: number; messageId: string };
  pushInteractionCreate(opts: {
    channelId: string;
    userId: string;
    username?: string;
    guildId?: string;
    type: 2 | 3;
    commandName?: string;
    customId?: string;
    interactionId?: string;
    token?: string;
  }): { seq: number; interactionId: string };
  requestReconnect(): void;
  dropWsConnection(): void;
  getHeartbeats(): number;
  getIdentifies(): Array<Record<string, unknown>>;
  getRestCalls(): DiscordRecordedRestCall[];
  injectRateLimit429(count?: number, retryAfterSec?: number): void;
  reset(): void;
  close(): Promise<void>;
}

export async function createDiscordSimulator(options?: {
  port?: number;
  botUserId?: string;
  heartbeatIntervalMs?: number;
}): Promise<DiscordSimulator> {
  const host = '127.0.0.1';
  const botUserId = options?.botUserId ?? '100000000000000001';
  const heartbeatIntervalMs = options?.heartbeatIntervalMs ?? 10_000;
  const keypair = generateDiscordEd25519Keypair();

  const connections = new Set<SimWsConnection>();
  const identifies: Array<Record<string, unknown>> = [];
  const identifyWaiters: Array<(d: Record<string, unknown>) => void> = [];
  const restCalls: DiscordRecordedRestCall[] = [];

  let heartbeats = 0;
  let seq = 1;
  let msgCounter = 1;
  let rateLimitRemaining = 0;
  let rateLimitRetryAfterSec = 1;

  const server = http.createServer((req, res) => {
    void (async () => {
      const parsed = new URL(req.url ?? '/', `http://${host}`);
      const method = (req.method ?? 'GET').toUpperCase();
      const rawBody = await readBodyText(req);
      let parsedBody: unknown = rawBody;
      try {
        parsedBody = rawBody ? (JSON.parse(rawBody) as unknown) : null;
      } catch {
        // multipart form data
      }

      const record = (statusCode: number) => {
        restCalls.push({
          method,
          path: parsed.pathname,
          body: parsedBody,
          statusCode,
          timestamp: new Date().toISOString(),
        });
      };

      if (
        rateLimitRemaining > 0
        && (parsed.pathname.includes('/messages') || parsed.pathname.includes('/interactions/'))
      ) {
        rateLimitRemaining -= 1;
        record(429);
        sendJson(
          res,
          429,
          { message: 'You are being rate limited.', retry_after: rateLimitRetryAfterSec, global: false },
          { 'retry-after': String(rateLimitRetryAfterSec) },
        );
        return;
      }

      if (method === 'GET' && parsed.pathname === '/api/v10/users/@me') {
        record(200);
        sendJson(res, 200, { id: botUserId, username: 'OdiTestBot', global_name: 'Odi Test Bot' });
        return;
      }

      if (method === 'GET' && parsed.pathname === '/api/v10/gateway/bot') {
        record(200);
        const addr = server.address() as AddressInfo;
        sendJson(res, 200, { url: `ws://${host}:${addr.port}/gateway`, shards: 1 });
        return;
      }

      if (method === 'POST' && /^\/api\/v10\/channels\/[^/]+\/messages$/.test(parsed.pathname)) {
        const id = `90000000000000${msgCounter++}`;
        record(200);
        sendJson(res, 200, { id });
        return;
      }

      if (method === 'PATCH' && /^\/api\/v10\/channels\/[^/]+\/messages\/[^/]+$/.test(parsed.pathname)) {
        const parts = parsed.pathname.split('/');
        record(200);
        sendJson(res, 200, { id: parts[parts.length - 1] });
        return;
      }

      if (
        method === 'POST' && /^\/api\/v10\/interactions\/[^/]+\/[^/]+\/callback$/.test(parsed.pathname)
      ) {
        record(204);
        res.writeHead(204);
        res.end();
        return;
      }

      if (
        method === 'PATCH' && /^\/api\/v10\/webhooks\/[^/]+\/[^/]+\/messages\/@original$/.test(parsed.pathname)
      ) {
        const id = `91000000000000${msgCounter++}`;
        record(200);
        sendJson(res, 200, { id });
        return;
      }

      if (
        (method === 'POST' && /^\/api\/v10\/channels\/[^/]+\/typing$/.test(parsed.pathname))
        || ((method === 'PUT' || method === 'DELETE') && parsed.pathname.includes('/reactions/'))
      ) {
        record(204);
        res.writeHead(204);
        res.end();
        return;
      }

      record(404);
      sendJson(res, 404, { message: `Unknown Discord mock path: ${parsed.pathname}` });
    })();
  });

  server.on('upgrade', (req, socket, head) => {
    handleWsUpgrade(req, socket as Socket, head, (conn) => {
      connections.add(conn);
      conn.onClose(() => connections.delete(conn));

      // Send Op 10 HELLO immediately on Gateway connect
      conn.sendText(JSON.stringify({ op: 10, d: { heartbeat_interval: heartbeatIntervalMs } }));

      conn.onMessage((msg) => {
        if (typeof msg !== 'string') return;
        let payload: { op?: number; d?: Record<string, unknown> };
        try {
          payload = JSON.parse(msg) as typeof payload;
        } catch {
          return;
        }

        if (payload.op === 1) {
          heartbeats += 1;
          conn.sendText(JSON.stringify({ op: 11 }));
        } else if (payload.op === 2) {
          const identifyData = payload.d ?? {};
          identifies.push(identifyData);
          const addr = server.address() as AddressInfo;
          conn.sendText(
            JSON.stringify({
              op: 0,
              s: seq++,
              t: 'READY',
              d: {
                v: 10,
                user: { id: botUserId, username: 'OdiTestBot', global_name: 'Odi Test Bot' },
                session_id: `sim_session_${randomUUID().slice(0, 8)}`,
                resume_gateway_url: `ws://${host}:${addr.port}/gateway`,
              },
            }),
          );
          while (identifyWaiters.length > 0) {
            identifyWaiters.shift()!(identifyData);
          }
        } else if (payload.op === 6) {
          conn.sendText(JSON.stringify({ op: 0, s: seq++, t: 'RESUMED', d: {} }));
        }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options?.port ?? 0, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const port = (server.address() as AddressInfo).port;
  const httpBaseUrl = `http://${host}:${port}`;
  const wsUrl = `ws://${host}:${port}/gateway`;

  const activeConn = (): SimWsConnection => {
    const conn = [...connections].find((c) => c.isOpen);
    if (!conn) throw new Error('No active Discord Gateway WebSocket client connected');
    return conn;
  };

  return {
    port,
    httpBaseUrl,
    wsUrl,
    botUserId,
    keypair,
    createRoutedFetch() {
      return createRewritingFetch([{ from: 'https://discord.com', to: httpBaseUrl }]);
    },
    waitForIdentify(timeoutMs = 5000) {
      if (identifies.length > 0) return Promise.resolve(identifies[identifies.length - 1]!);
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for Discord IDENTIFY')), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
        identifyWaiters.push((d) => {
          clearTimeout(timer);
          resolve(d);
        });
      });
    },
    pushMessageCreate(opts) {
      const conn = activeConn();
      const currentSeq = seq++;
      const messageId = opts.messageId ?? `80000000000000${msgCounter++}`;
      const content = opts.mentionBot ? `<@${botUserId}> ${opts.content}` : opts.content;
      conn.sendText(
        JSON.stringify({
          op: 0,
          s: currentSeq,
          t: 'MESSAGE_CREATE',
          d: {
            id: messageId,
            channel_id: opts.channelId,
            ...(opts.guildId ? { guild_id: opts.guildId } : {}),
            author: {
              id: opts.authorId,
              username: opts.authorUsername ?? 'discord_user',
              bot: opts.authorIsBot ?? false,
            },
            content,
            mentions: opts.mentionBot ? [{ id: botUserId, username: 'OdiTestBot' }] : [],
            attachments: opts.attachments ?? [],
          },
        }),
      );
      return { seq: currentSeq, messageId };
    },
    pushInteractionCreate(opts) {
      const openConns = [...connections].filter((c) => c.isOpen);
      if (openConns.length === 0) {
        throw new Error('No active Discord Gateway WebSocket client connected');
      }
      const currentSeq = seq++;
      const interactionId = opts.interactionId ?? `70000000000000${msgCounter++}`;
      const frame = JSON.stringify({
        op: 0,
        s: currentSeq,
        t: 'INTERACTION_CREATE',
        d: {
          id: interactionId,
          application_id: botUserId,
          type: opts.type,
          token: opts.token ?? `sim_int_token_${msgCounter++}`,
          channel_id: opts.channelId,
          ...(opts.guildId ? { guild_id: opts.guildId } : {}),
          user: { id: opts.userId, username: opts.username ?? 'discord_user' },
          data: opts.type === 2
            ? { name: opts.commandName ?? 'odi', options: [] }
            : { custom_id: opts.customId ?? 'approve:act_1', component_type: 2 },
        },
      });
      for (const conn of openConns) {
        conn.sendText(frame);
      }
      return { seq: currentSeq, interactionId };
    },
    requestReconnect() {
      const conn = activeConn();
      conn.sendText(JSON.stringify({ op: 7, d: null }));
    },
    dropWsConnection() {
      for (const conn of [...connections]) conn.terminate();
    },
    getHeartbeats: () => heartbeats,
    getIdentifies: () => identifies.map((i) => ({ ...i })),
    getRestCalls: () => restCalls.map((c) => ({ ...c })),
    injectRateLimit429(count = 1, retryAfterSec = 1) {
      rateLimitRemaining = count;
      rateLimitRetryAfterSec = retryAfterSec;
    },
    reset() {
      identifies.length = 0;
      restCalls.length = 0;
      heartbeats = 0;
      rateLimitRemaining = 0;
    },
    async close() {
      for (const conn of [...connections]) conn.terminate();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Slack Simulator
// ---------------------------------------------------------------------------

export function buildSlackSignedWebhook(opts: {
  signingSecret: string;
  payload: Record<string, unknown>;
  mode?: WebhookSignatureMode;
  timestampSec?: number;
}): BuiltSignedWebhook {
  const mode = opts.mode ?? 'valid';
  const nowSec = Math.floor(Date.now() / 1000);
  const timestampSec = opts.timestampSec ?? (mode === 'expired_replay' ? nowSec - 600 : nowSec);
  const rawBody = JSON.stringify(opts.payload);
  const base = `v0:${timestampSec}:${rawBody}`;
  const validSig = `v0=${createHmac('sha256', opts.signingSecret).update(base, 'utf8').digest('hex')}`;
  const signature = mode === 'bad_signature'
    ? `${validSig.slice(0, -2)}${validSig.endsWith('00') ? 'ff' : '00'}`
    : validSig;

  return {
    rawBody,
    timestampSec,
    headers: {
      'content-type': 'application/json',
      'x-slack-request-timestamp': String(timestampSec),
      'x-slack-signature': signature,
    },
  };
}

export interface SlackEnvelopeAckRecord {
  envelopeId: string;
  type: string;
  sentAtMs: number;
  ackedAtMs: number;
  ackLatencyMs: number;
  payload: Record<string, unknown>;
}

export interface SlackRecordedApiCall {
  method: string;
  path: string;
  body: unknown;
  statusCode: number;
  timestamp: string;
}

export interface SlackSimulator {
  readonly port: number;
  readonly httpBaseUrl: string;
  readonly wsUrl: string;
  readonly botUserId: string;
  readonly teamId: string;
  createRoutedFetch(): typeof fetch;
  waitForWsConnection(minConnections?: number, timeoutMs?: number): Promise<void>;
  pushAppMention(opts: {
    channel: string;
    user: string;
    text: string;
    ts?: string;
    threadTs?: string;
    eventId?: string;
    envelopeId?: string;
  }): { envelopeId: string; eventId: string; ts: string };
  pushDirectMessage(opts: {
    channel: string;
    user: string;
    text: string;
    ts?: string;
    eventId?: string;
    envelopeId?: string;
  }): { envelopeId: string; eventId: string; ts: string };
  pushInteractive(opts: {
    channel: string;
    user: string;
    kind: 'approve' | 'reject' | 'deploy';
    targetId?: string;
    messageTs?: string;
    threadTs?: string;
    envelopeId?: string;
  }): { envelopeId: string };
  pushDisconnect(reason?: string): void;
  waitForEnvelopeAck(envelopeId: string, timeoutMs?: number): Promise<SlackEnvelopeAckRecord>;
  getEnvelopeAcks(): SlackEnvelopeAckRecord[];
  getConnectionsOpenCount(): number;
  getApiCalls(): SlackRecordedApiCall[];
  injectRateLimit429(count?: number, retryAfterSec?: number): void;
  reset(): void;
  close(): Promise<void>;
}

export async function createSlackSimulator(options?: {
  port?: number;
  botUserId?: string;
  teamId?: string;
}): Promise<SlackSimulator> {
  const host = '127.0.0.1';
  const botUserId = options?.botUserId ?? 'U01SIMBOT';
  const teamId = options?.teamId ?? 'T01SIMTEAM';

  const connections = new Set<SimWsConnection>();
  let totalConnectionsCount = 0;
  const connWaiters: Array<{ minCount: number; resolve: () => void }> = [];
  const apiCalls: SlackRecordedApiCall[] = [];
  const acks: SlackEnvelopeAckRecord[] = [];
  const pendingEnvelopes = new Map<string, { type: string; sentAtMs: number }>();
  const ackWaiters = new Map<string, Array<(rec: SlackEnvelopeAckRecord) => void>>();

  let connectionsOpenCount = 0;
  let rateLimitRemaining = 0;
  let rateLimitRetryAfterSec = 1;
  let tsCounter = 1;

  const nextSlackTs = () => `${Math.floor(Date.now() / 1000)}.${String(tsCounter++).padStart(6, '0')}`;

  const server = http.createServer((req, res) => {
    void (async () => {
      const parsed = new URL(req.url ?? '/', `http://${host}`);
      const method = (req.method ?? 'POST').toUpperCase();
      const rawBody = await readBodyText(req);
      let parsedBody: unknown = rawBody;
      try {
        parsedBody = rawBody ? (JSON.parse(rawBody) as unknown) : null;
      } catch {
        // urlencoded or binary upload
      }

      const record = (statusCode: number) => {
        apiCalls.push({
          method,
          path: parsed.pathname,
          body: parsedBody,
          statusCode,
          timestamp: new Date().toISOString(),
        });
      };

      if (
        rateLimitRemaining > 0
        && (parsed.pathname === '/api/chat.postMessage' || parsed.pathname === '/api/chat.update')
      ) {
        rateLimitRemaining -= 1;
        record(429);
        sendJson(
          res,
          429,
          { ok: false, error: 'ratelimited' },
          { 'retry-after': String(rateLimitRetryAfterSec) },
        );
        return;
      }

      if (method === 'POST' && parsed.pathname === '/api/auth.test') {
        record(200);
        sendJson(res, 200, {
          ok: true,
          user_id: botUserId,
          user: 'odi_sim_bot',
          team: 'Sim Workspace',
          team_id: teamId,
        });
        return;
      }

      if (method === 'POST' && parsed.pathname === '/api/apps.connections.open') {
        connectionsOpenCount += 1;
        record(200);
        const addr = server.address() as AddressInfo;
        sendJson(res, 200, {
          ok: true,
          url: `ws://${host}:${addr.port}/socket-mode?ticket=${connectionsOpenCount}`,
        });
        return;
      }

      if (method === 'POST' && parsed.pathname === '/api/chat.postMessage') {
        const bodyObj = parsedBody && typeof parsedBody === 'object' ? (parsedBody as Record<string, unknown>) : {};
        record(200);
        sendJson(res, 200, {
          ok: true,
          channel: bodyObj.channel ?? 'C_SIM',
          ts: nextSlackTs(),
        });
        return;
      }

      if (method === 'POST' && parsed.pathname === '/api/chat.update') {
        const bodyObj = parsedBody && typeof parsedBody === 'object' ? (parsedBody as Record<string, unknown>) : {};
        record(200);
        sendJson(res, 200, {
          ok: true,
          channel: bodyObj.channel ?? 'C_SIM',
          ts: bodyObj.ts ?? nextSlackTs(),
        });
        return;
      }

      if (
        method === 'POST'
        && (parsed.pathname === '/api/reactions.add' || parsed.pathname === '/api/reactions.remove')
      ) {
        record(200);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && parsed.pathname === '/api/files.getUploadURLExternal') {
        const addr = server.address() as AddressInfo;
        record(200);
        sendJson(res, 200, {
          ok: true,
          upload_url: `http://${host}:${addr.port}/upload-sink`,
          file_id: `F_SIM_${tsCounter++}`,
        });
        return;
      }

      if (method === 'POST' && (parsed.pathname === '/api/files.completeUploadExternal' || parsed.pathname === '/upload-sink')) {
        record(200);
        sendJson(res, 200, { ok: true });
        return;
      }

      record(404);
      sendJson(res, 404, { ok: false, error: `unknown_path:${parsed.pathname}` });
    })();
  });

  server.on('upgrade', (req, socket, head) => {
    handleWsUpgrade(req, socket as Socket, head, (conn) => {
      connections.add(conn);
      totalConnectionsCount += 1;
      conn.onClose(() => connections.delete(conn));

      // Slack Socket Mode sends hello immediately upon connect
      conn.sendText(
        JSON.stringify({
          type: 'hello',
          num_connections: connections.size,
          debug_info: { host: 'sim-slack', build_number: 1 },
          connection_info: { app_id: 'A_SIM_APP' },
        }),
      );

      conn.onMessage((msg) => {
        if (typeof msg !== 'string') return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(msg) as Record<string, unknown>;
        } catch {
          return;
        }
        const envId = typeof parsed.envelope_id === 'string' ? parsed.envelope_id : '';
        if (!envId) return;
        const sent = pendingEnvelopes.get(envId);
        const now = Date.now();
        const rec: SlackEnvelopeAckRecord = {
          envelopeId: envId,
          type: sent?.type ?? 'unknown',
          sentAtMs: sent?.sentAtMs ?? now,
          ackedAtMs: now,
          ackLatencyMs: sent ? Math.max(0, now - sent.sentAtMs) : 0,
          payload: parsed,
        };
        acks.push(rec);
        const waiters = ackWaiters.get(envId);
        if (waiters) {
          ackWaiters.delete(envId);
          for (const w of waiters) w(rec);
        }
      });

      for (let i = connWaiters.length - 1; i >= 0; i -= 1) {
        if (totalConnectionsCount >= connWaiters[i]!.minCount) {
          const waiter = connWaiters.splice(i, 1)[0]!;
          waiter.resolve();
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options?.port ?? 0, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const port = (server.address() as AddressInfo).port;
  const httpBaseUrl = `http://${host}:${port}`;
  const wsUrl = `ws://${host}:${port}/socket-mode`;

  const activeConn = (): SimWsConnection => {
    const conn = [...connections].find((c) => c.isOpen);
    if (!conn) throw new Error('No active Slack Socket Mode WebSocket client connected');
    return conn;
  };

  const sendEnvelope = (type: string, envelopeId: string, payload: Record<string, unknown>) => {
    const conn = activeConn();
    pendingEnvelopes.set(envelopeId, { type, sentAtMs: Date.now() });
    conn.sendText(
      JSON.stringify({
        envelope_id: envelopeId,
        type,
        accepts_response_payload: type === 'interactive',
        payload,
      }),
    );
  };

  return {
    port,
    httpBaseUrl,
    wsUrl,
    botUserId,
    teamId,
    createRoutedFetch() {
      return createRewritingFetch([{ from: 'https://slack.com', to: httpBaseUrl }]);
    },
    waitForWsConnection(minConnections = 1, timeoutMs = 5000) {
      if (totalConnectionsCount >= minConnections && [...connections].some((c) => c.isOpen)) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for Slack WS connection #${minConnections}`)),
          timeoutMs,
        );
        if (typeof timer.unref === 'function') timer.unref();
        connWaiters.push({
          minCount: minConnections,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        });
      });
    },
    pushAppMention(opts) {
      const envelopeId = opts.envelopeId ?? `env_mention_${randomUUID().slice(0, 8)}`;
      const eventId = opts.eventId ?? `Ev_${randomUUID().slice(0, 8)}`;
      const ts = opts.ts ?? nextSlackTs();
      sendEnvelope('events_api', envelopeId, {
        team_id: teamId,
        event_id: eventId,
        event: {
          type: 'app_mention',
          user: opts.user,
          text: `<@${botUserId}> ${opts.text}`,
          channel: opts.channel,
          channel_type: 'channel',
          ts,
          ...(opts.threadTs ? { thread_ts: opts.threadTs } : {}),
        },
      });
      return { envelopeId, eventId, ts };
    },
    pushDirectMessage(opts) {
      const envelopeId = opts.envelopeId ?? `env_dm_${randomUUID().slice(0, 8)}`;
      const eventId = opts.eventId ?? `Ev_${randomUUID().slice(0, 8)}`;
      const ts = opts.ts ?? nextSlackTs();
      sendEnvelope('events_api', envelopeId, {
        team_id: teamId,
        event_id: eventId,
        event: {
          type: 'message',
          channel_type: 'im',
          user: opts.user,
          text: opts.text,
          channel: opts.channel,
          ts,
        },
      });
      return { envelopeId, eventId, ts };
    },
    pushInteractive(opts) {
      const envelopeId = opts.envelopeId ?? `env_int_${randomUUID().slice(0, 8)}`;
      sendEnvelope('interactive', envelopeId, {
        type: 'block_actions',
        team: { id: teamId },
        user: { id: opts.user, username: opts.user },
        channel: { id: opts.channel },
        message: {
          ts: opts.messageTs ?? nextSlackTs(),
          ...(opts.threadTs ? { thread_ts: opts.threadTs } : {}),
        },
        actions: [
          {
            action_id: `om_${opts.kind}_${opts.targetId ?? '1'}`,
            value: JSON.stringify({ kind: opts.kind, targetId: opts.targetId }),
          },
        ],
      });
      return { envelopeId };
    },
    pushDisconnect(reason = 'refresh_requested') {
      const conn = activeConn();
      conn.sendText(JSON.stringify({ type: 'disconnect', reason, debug_info: { host: 'sim-slack' } }));
    },
    waitForEnvelopeAck(envelopeId: string, timeoutMs = 3000) {
      const existing = acks.find((a) => a.envelopeId === envelopeId);
      if (existing) return Promise.resolve(existing);
      return new Promise<SlackEnvelopeAckRecord>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for Slack envelope ACK ${envelopeId}`)),
          timeoutMs,
        );
        if (typeof timer.unref === 'function') timer.unref();
        const list = ackWaiters.get(envelopeId) ?? [];
        list.push((rec) => {
          clearTimeout(timer);
          resolve(rec);
        });
        ackWaiters.set(envelopeId, list);
      });
    },
    getEnvelopeAcks: () => acks.map((a) => ({ ...a })),
    getConnectionsOpenCount: () => connectionsOpenCount,
    getApiCalls: () => apiCalls.map((c) => ({ ...c })),
    injectRateLimit429(count = 1, retryAfterSec = 1) {
      rateLimitRemaining = count;
      rateLimitRetryAfterSec = retryAfterSec;
    },
    reset() {
      apiCalls.length = 0;
      acks.length = 0;
      pendingEnvelopes.clear();
      connectionsOpenCount = 0;
      rateLimitRemaining = 0;
    },
    async close() {
      for (const conn of [...connections]) conn.terminate();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
