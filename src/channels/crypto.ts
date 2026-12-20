import {
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto';
import {
  CHANNEL_CREDENTIAL_FIELDS,
  type ChannelCredentialField,
  type ChannelCredentialsInput,
  type ChannelCredentialsMask,
} from '../../shared/channels.ts';
import { CloudError } from '../contracts/errors.ts';
import type { AppConfig } from '../infra/config.ts';
import { openSecret, sealSecret, secretBoxKey } from '../infra/secret-box.ts';

const PUBLIC_CREDENTIAL_FIELDS = new Set<ChannelCredentialField>([
  'appId',
  'applicationId',
  'corpId',
  'agentId',
  'ilinkBotId',
  'ilinkUserId',
]);

// ASN.1 DER wrappers for raw 32-byte Ed25519 keys in Node crypto.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export type ChannelCipherConfig = Pick<
  AppConfig,
  'AUTH_MODE' | 'ALLOW_INSECURE_DEV_AUTH' | 'NODE_ENV'
> & Partial<Pick<AppConfig, 'CHANNEL_CREDENTIAL_ENCRYPTION_KEY' | 'PILOT_GRANT_ENCRYPTION_KEY'>>;

export class ChannelCredentialCipher {
  private readonly key?: Buffer;

  constructor(config: ChannelCipherConfig) {
    const rawSecret = config.CHANNEL_CREDENTIAL_ENCRYPTION_KEY ?? config.PILOT_GRANT_ENCRYPTION_KEY;
    this.key = secretBoxKey(rawSecret, config, 'openmotion-dev-only-channel-credential-key');
  }

  private requireKey(): Buffer {
    if (!this.key) {
      throw new CloudError(
        'SERVICE_UNAVAILABLE',
        'Configure CHANNEL_CREDENTIAL_ENCRYPTION_KEY on the server.',
        { status: 503 },
      );
    }
    return this.key;
  }

  private aad(workspaceId: string, ownerId: string, channelId: string): readonly unknown[] {
    return ['channel', 1, workspaceId, ownerId, channelId];
  }

  seal(
    scope: { workspaceId: string; ownerId: string; channelId: string },
    credentials: ChannelCredentialsInput,
  ): { keyVersion: number; encrypted: string } {
    const cleaned: ChannelCredentialsInput = {};
    for (const field of CHANNEL_CREDENTIAL_FIELDS) {
      const val = credentials[field];
      if (typeof val === 'string' && val.length > 0) {
        cleaned[field] = val;
      }
    }
    return {
      keyVersion: 1,
      encrypted: sealSecret(
        this.requireKey(),
        JSON.stringify(cleaned),
        this.aad(scope.workspaceId, scope.ownerId, scope.channelId),
      ),
    };
  }

  open(
    scope: { workspaceId: string; ownerId: string; channelId: string },
    row: { keyVersion: number; encrypted: string },
  ): ChannelCredentialsInput {
    const key = this.requireKey();
    try {
      if (row.keyVersion !== 1) throw new Error('Unsupported credential key version');
      const raw = openSecret(key, row.encrypted, this.aad(scope.workspaceId, scope.ownerId, scope.channelId));
      const parsed = JSON.parse(raw.toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid credential payload');
      }
      const out: ChannelCredentialsInput = {};
      for (const field of CHANNEL_CREDENTIAL_FIELDS) {
        const val = (parsed as Record<string, unknown>)[field];
        if (typeof val === 'string' && val.length > 0) {
          out[field] = val;
        }
      }
      return out;
    } catch (error) {
      if (error instanceof CloudError) throw error;
      throw new CloudError(
        'SERVICE_UNAVAILABLE',
        'Saved channel credentials could not be decrypted.',
        { status: 503 },
      );
    }
  }
}

export function maskChannelCredentials(credentials: ChannelCredentialsInput): ChannelCredentialsMask {
  const configuredFields: ChannelCredentialField[] = [];
  const hints: Partial<Record<ChannelCredentialField, string>> = {};
  for (const field of CHANNEL_CREDENTIAL_FIELDS) {
    const value = credentials[field];
    if (typeof value !== 'string' || value.length === 0) continue;
    configuredFields.push(field);
    if (PUBLIC_CREDENTIAL_FIELDS.has(field)) {
      hints[field] = value;
    } else if (value.length <= 6) {
      hints[field] = '••••';
    } else {
      hints[field] = `••••${value.slice(-4)}`;
    }
  }
  return { configuredFields, hints };
}

export function generateWebhookSecret(): string {
  return `om_chw_${randomBytes(24).toString('base64url')}`;
}

export function generatePairingCode(length = 8): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(length);
  let code = '';
  for (let i = 0; i < length; i += 1) {
    code += alphabet[bytes[i]! % alphabet.length];
  }
  return code;
}

export function hashWebhookSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Verifies Discord Ed25519 webhook request signatures.
 */
export function verifyDiscordEd25519(
  publicKeyHex: string,
  timestamp: string,
  rawBody: string | Buffer,
  signatureHex: string,
): boolean {
  try {
    if (!publicKeyHex || !timestamp || !signatureHex) return false;
    const pubBytes = Buffer.from(publicKeyHex.trim(), 'hex');
    const sigBytes = Buffer.from(signatureHex.trim(), 'hex');
    if (pubBytes.length !== 32 || sigBytes.length !== 64) return false;
    const keyObject = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, pubBytes]),
      format: 'der',
      type: 'spki',
    });
    const bodyBuf = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
    const message = Buffer.concat([Buffer.from(timestamp, 'utf8'), bodyBuf]);
    return cryptoVerify(null, message, keyObject, sigBytes);
  } catch {
    return false;
  }
}

/**
 * Derives the deterministic 32-byte Ed25519 seed from a QQ Bot AppSecret by
 * repeating the secret bytes until length 32, matching Tencent's official spec.
 */
export function deriveQqEd25519Seed(appSecret: string): Buffer {
  const secretBuf = Buffer.from(appSecret, 'utf8');
  if (secretBuf.length === 0) {
    throw new Error('QQ AppSecret cannot be empty');
  }
  const seed = Buffer.alloc(32);
  let offset = 0;
  while (offset < 32) {
    const chunk = Math.min(secretBuf.length, 32 - offset);
    secretBuf.copy(seed, offset, 0, chunk);
    offset += chunk;
  }
  return seed;
}

export function qqEd25519PrivateKey(appSecret: string) {
  const seed = deriveQqEd25519Seed(appSecret);
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
}

/**
 * Signs QQ Bot Webhook Op 13 callback URL validation challenges (`event_ts + plain_token`).
 */
export function signQqWebhookChallenge(appSecret: string, eventTs: string, plainToken: string): string {
  const privateKey = qqEd25519PrivateKey(appSecret);
  const message = Buffer.from(`${eventTs}${plainToken}`, 'utf8');
  return cryptoSign(null, message, privateKey).toString('hex');
}

/**
 * Verifies incoming QQ Bot Webhook Ed25519 signatures using the derived public key.
 */
export function verifyQqEd25519(
  appSecret: string,
  timestamp: string,
  rawBody: string | Buffer,
  signatureHex: string,
): boolean {
  try {
    if (!appSecret || !timestamp || !signatureHex) return false;
    const sigBytes = Buffer.from(signatureHex.trim(), 'hex');
    if (sigBytes.length !== 64) return false;
    const privateKey = qqEd25519PrivateKey(appSecret);
    const publicKey = createPublicKey(privateKey);
    const bodyBuf = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
    const message = Buffer.concat([Buffer.from(timestamp, 'utf8'), bodyBuf]);
    return cryptoVerify(null, message, publicKey, sigBytes);
  } catch {
    return false;
  }
}

/**
 * Verifies Slack Events API / Interactions HMAC-SHA256 signatures with a 5-minute replay guard.
 */
export function verifySlackSignature(
  signingSecret: string,
  timestamp: string,
  rawBody: string | Buffer,
  signatureHeader: string,
  nowMs = Date.now(),
): boolean {
  if (!signingSecret || !timestamp || !signatureHeader) return false;
  if (!/^\d{9,12}$/.test(timestamp.trim())) return false;
  const tsSeconds = Number.parseInt(timestamp.trim(), 10);
  if (!Number.isFinite(tsSeconds) || Math.abs(nowMs / 1000 - tsSeconds) > 300) {
    return false;
  }
  const bodyStr = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const base = `v0:${timestamp.trim()}:${bodyStr}`;
  const expected = `v0=${createHmac('sha256', signingSecret).update(base, 'utf8').digest('hex')}`;
  return timingSafeEqualString(expected, signatureHeader.trim());
}

/**
 * Verifies Feishu / Lark Webhook v2 SHA-256 request signatures.
 */
export function verifyFeishuSignature(
  encryptKey: string,
  timestamp: string,
  nonce: string,
  rawBody: string | Buffer,
  signatureHeader: string,
): boolean {
  if (!encryptKey || !timestamp || !nonce || !signatureHeader) return false;
  const bodyStr = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const digest = createHash('sha256')
    .update(`${timestamp}${nonce}${encryptKey}${bodyStr}`, 'utf8')
    .digest('hex');
  return timingSafeEqualString(digest, signatureHeader.trim());
}

/**
 * Decrypts Feishu / Lark encrypted event payloads (AES-256-CBC with SHA-256(encryptKey)).
 */
export function decryptFeishuPayload(encryptKey: string, encryptedBase64: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const raw = Buffer.from(encryptedBase64, 'base64');
  if (raw.length <= 16) throw new Error('Feishu encrypted payload is too short');
  const iv = raw.subarray(0, 16);
  const ciphertext = raw.subarray(16);
  const decipher = createDecipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/**
 * Verifies Enterprise WeCom SHA-1 callback signatures.
 */
export function verifyWecomSignature(
  token: string,
  timestamp: string,
  nonce: string,
  msgEncrypt: string,
  signature: string,
): boolean {
  if (!token || !timestamp || !nonce || !signature) return false;
  const sorted = [token, timestamp, nonce, msgEncrypt].sort().join('');
  const digest = createHash('sha1').update(sorted, 'utf8').digest('hex');
  return timingSafeEqualString(digest, signature.trim().toLowerCase());
}

/**
 * Decrypts Enterprise WeCom AES-256-CBC callback payloads (43-char base64 EncodingAESKey).
 */
export function decryptWecomPayload(
  encodingAesKey: string,
  encryptedBase64: string,
): { message: string; corpId: string } {
  const key = Buffer.from(`${encodingAesKey.trim()}=`, 'base64');
  if (key.length !== 32) {
    throw new Error('WeCom EncodingAESKey must decode to 32 bytes');
  }
  const iv = key.subarray(0, 16);
  const decipher = createDecipheriv('aes-256-cbc', key, iv);
  decipher.setAutoPadding(false);
  const padded = Buffer.concat([decipher.update(Buffer.from(encryptedBase64, 'base64')), decipher.final()]);
  const padLen = padded[padded.length - 1] ?? 0;
  if (padLen < 1 || padLen > 32 || padLen > padded.length) {
    throw new Error('Invalid WeCom PKCS#7 padding');
  }
  const content = padded.subarray(0, padded.length - padLen);
  if (content.length < 20) throw new Error('WeCom decrypted payload is too short');
  const msgLen = content.readUInt32BE(16);
  if (20 + msgLen > content.length) throw new Error('WeCom decrypted payload length mismatch');
  const message = content.subarray(20, 20 + msgLen).toString('utf8');
  const corpId = content.subarray(20 + msgLen).toString('utf8');
  return { message, corpId };
}
