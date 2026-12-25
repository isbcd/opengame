import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { createLogger, type Logger } from '../../infra/logger.ts';
import { reviewSettings, type ReviewConfig, type ReviewAction } from '../../services/html-community/review-card.ts';
import type { applyReviewAction } from '../../services/html-community/review-queue.ts';

const id = z.string().min(1).max(128);
const callback = z.object({
  schema: z.literal('2.0'),
  header: z.object({ event_type: z.literal('card.action.trigger'), event_id: id, app_id: id, token: id }),
  event: z.object({
    operator: z.object({ open_id: id }),
    context: z.object({ open_message_id: id, open_chat_id: id }),
    action: z.object({ tag: z.literal('button'), value: z.object({
      submissionId: id, version: z.string().regex(/^[a-f0-9]{64}$/),
      decision: z.enum(['approved', 'rejected', 'taken_down', 'refresh']),
    }) }),
  }),
});
const envelope = z.object({ encrypt: z.string() }).strict();
const challenge = z.object({ type: z.literal('url_verification'), challenge: id, token: id }).strict();

function equal(a: string, b: string) {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

type Rejection =
  | 'bad_nonce' | 'bad_timestamp' | 'expired_timestamp' | 'bad_signature' | 'missing_signature'
  | 'bad_envelope' | 'decrypt_failed' | 'bad_payload' | 'bad_shape' | 'token' | 'app' | 'chat';

function decode(headers: Headers, body: Buffer, key: string): Rejection | { nonce: string | null; payload: unknown } {
  const timestamp = headers.get('X-Lark-Request-Timestamp') ?? '';
  const signature = headers.get('X-Lark-Signature');
  let nonce: string | null = null;
  if (signature !== null) {
    nonce = headers.get('X-Lark-Request-Nonce');
    if (!nonce || nonce.length > 128) return 'bad_nonce';
    if (!/^\d{10}$/.test(timestamp)) return 'bad_timestamp';
    if (Math.abs(Date.now() - Number(timestamp) * 1000) > 300_000) return 'expired_timestamp';
    const digest = createHash('sha256').update(timestamp).update(nonce).update(key).update(body).digest('hex');
    if (!equal(signature, digest)) return 'bad_signature';
  }
  const { encrypt } = envelope.parse(JSON.parse(body.toString('utf8')));
  const bytes = Buffer.from(encrypt, 'base64');
  if (bytes.length < 32 || bytes.length % 16 || bytes.toString('base64') !== encrypt) return 'bad_envelope';
  let decoded: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-cbc', createHash('sha256').update(key).digest(), bytes.subarray(0, 16));
    decoded = Buffer.concat([decipher.update(bytes.subarray(16)), decipher.final()]);
  } catch {
    return 'decrypt_failed';
  }
  try {
    return { nonce, payload: JSON.parse(decoded.toString('utf8')) as unknown };
  } catch {
    return 'bad_payload';
  }
}

type Apply = (input: ReviewAction) => ReturnType<typeof applyReviewAction>;

export function createFeishuReviewRoutes(config: ReviewConfig, apply: Apply, logger: Pick<Logger, 'warn'> = createLogger()) {
  const app = new Hono();
  const settings = reviewSettings(config);
  if (!settings) return app;
  app.post('/feishu', bodyLimit({ maxSize: 64 * 1024 }), async c => {
    const reject = (reason: Rejection, fields?: string[]) => {
      logger.warn('html_review_callback_rejected', fields?.length ? { reason, fields } : { reason });
      return c.body(null, 403);
    };
    let request: ReturnType<typeof decode>;
    try {
      request = decode(c.req.raw.headers, Buffer.from(await c.req.arrayBuffer()), settings.encryptKey);
    } catch {
      return reject('bad_envelope');
    }
    if (typeof request === 'string') return reject(request);
    // Only static schema paths are safe. Zod reports missing literals as invalid_value.
    const badShape = (error: z.ZodError) => reject('bad_shape', error.issues.flatMap(issue => {
      if (!issue.path.length) return [];
      if (issue.code === 'invalid_value') {
        const field = issue.path.reduce<unknown>((value, key) =>
          value && typeof value === 'object' ? Reflect.get(value, key) : undefined, request.payload);
        if (typeof field === 'string') return [];
      } else if (issue.code !== 'invalid_type') return [];
      return [issue.path.join('.')];
    }));
    if (request.payload && typeof request.payload === 'object' && 'type' in request.payload) {
      const verification = challenge.safeParse(request.payload);
      if (!verification.success) return badShape(verification.error);
      if (!equal(verification.data.token, settings.token)) return reject('token');
      return c.json({ challenge: verification.data.challenge });
    }
    if (!request.nonce) return reject('missing_signature');
    const parsed = callback.safeParse(request.payload);
    if (!parsed.success) return badShape(parsed.error);
    const { event, header } = parsed.data;
    if (!equal(header.token, settings.token)) return reject('token');
    if (header.app_id !== settings.appId) return reject('app');
    if (event.context.open_chat_id !== settings.chatId) return reject('chat');
    const actorId = event.operator.open_id;
    if (!settings.reviewers.has(actorId)) {
      return c.json({ toast: { type: 'error', content: '你没有审核权限' } });
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const action = apply({
        ...event.action.value, actorId, messageId: event.context.open_message_id,
        eventId: header.event_id, nonce: request.nonce,
      });
      const status = await Promise.race([action, new Promise<'pending'>(resolve => {
        timer = setTimeout(() => resolve('pending'), 2200);
      })]);
      if (status === 'refresh') return c.json({ toast: { type: 'info', content: '正在刷新预览，请稍后打开原卡片' } });
      if (status === 'accepted') return c.json({ toast: { type: 'success', content: '审核已完成' } });
      if (status === 'pending') return c.json({ toast: { type: 'info', content: '处理中，请以卡片更新为准' } });
      if (status === 'processed') return c.json({ toast: { type: 'info', content: '已处理，请以首次结果为准' } });
      return c.json({ toast: { type: 'error', content: status === 'expired' ? '已过期，请看新卡片' : '无效或重复的操作' } });
    } catch {
      return c.json({ toast: { type: 'error', content: '审核暂不可用，请重试' } });
    } finally {
      clearTimeout(timer);
    }
  });
  return app;
}
