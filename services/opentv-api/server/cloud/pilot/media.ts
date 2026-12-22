import { z } from 'zod';
import { standaloneApiPrefix } from '../../../../../packages/opentv-shared/api-prefix.ts';
import type { WorkspaceActor } from '../../../../../packages/opentv-shared/cloud-contracts.ts';
import { Denied, id, type DeniedStatus } from './access.ts';

export const node = z.looseObject({ id, type: z.string().optional(), data: z.record(z.string(), z.unknown()) });
export const edge = z.looseObject({ source: id, target: id });
export const graphSchema = z.looseObject({
  nodes: z.array(node).default([]),
  edges: z.array(edge).default([]),
});
const mediaInput = z.object({
  model: z.string().min(1).max(256),
  nodeType: z.string().optional(),
  mode: z.string().optional(),
  resolution: z.string().min(1).max(32).optional(),
  durationSec: z.number().int().positive().optional(),
  aspectRatio: z.string().optional(),
  generateAudio: z.boolean().optional(),
  prompt: z.string().max(16_000).optional(),
  dialogueText: z.string().max(16_000).optional(),
  text: z.string().max(16_000).optional(),
  batchCount: z.literal(1).optional(),
});

const MAX_UPSTREAM_ERROR_BYTES = 4096;

function sanitizeUpstreamText(raw: string): string {
  return raw
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[redacted-uri]')
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[redacted-auth]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted-key]')
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function normalizeUpstreamCode(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const normalized = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized.length >= 2 && normalized.length <= 64 ? normalized : fallback;
}

function defaultClientStatusAndCode(status: number): { status: DeniedStatus; code: string; fallbackMessage: string } {
  switch (status) {
    case 400:
      return { status: 400, code: 'MEDIA_REQUEST_INVALID', fallbackMessage: 'Media request parameters were rejected.' };
    case 401:
      // Upstream 401 on an internal-token call is a backend/service auth failure, not an end-user OIDC expiry.
      return { status: 503, code: 'MEDIA_UPSTREAM_AUTH_FAILED', fallbackMessage: 'Media service authentication is temporarily unavailable.' };
    case 402:
      return { status: 402, code: 'INSUFFICIENT_BALANCE', fallbackMessage: 'Insufficient workspace credits for media generation.' };
    case 403:
      return { status: 403, code: 'MEDIA_FORBIDDEN', fallbackMessage: 'Workspace does not have access to the requested media model.' };
    case 404:
      return { status: 404, code: 'MEDIA_MODEL_NOT_FOUND', fallbackMessage: 'Requested media model was not found.' };
    case 409:
      return { status: 409, code: 'MEDIA_CONFLICT', fallbackMessage: 'Media request conflicted with current state.' };
    case 422:
      return { status: 422, code: 'MEDIA_REQUEST_INVALID', fallbackMessage: 'Media request parameters were rejected.' };
    case 429:
      return { status: 429, code: 'MEDIA_RATE_LIMITED', fallbackMessage: 'Media service rate limit exceeded. Please retry shortly.' };
    default:
      return { status: 400, code: 'MEDIA_CLIENT_ERROR', fallbackMessage: `Media service rejected the request (HTTP ${status}).` };
  }
}

async function readBoundedErrorBody(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_UPSTREAM_ERROR_BYTES) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const remaining = MAX_UPSTREAM_ERROR_BYTES - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (value.byteLength >= remaining) break;
    }
  } catch {
    return '';
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function parseUpstreamClientError(response: Response): Promise<Denied> {
  const defaults = defaultClientStatusAndCode(response.status);
  if (response.status === 401) {
    // Upstream 401 on an internal-token call is a backend auth failure; never expose raw upstream auth text/code.
    await response.body?.cancel();
    return new Denied(defaults.status, defaults.code, { detail: defaults.fallbackMessage });
  }
  const rawText = await readBoundedErrorBody(response);
  let parsed: Record<string, unknown> | null = null;
  if (rawText.trim().startsWith('{')) {
    try {
      const json = JSON.parse(rawText);
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        parsed = json as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  }
  const nestedError =
    parsed?.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
      ? (parsed.error as Record<string, unknown>)
      : undefined;
  const rawCode =
    nestedError?.code
    ?? parsed?.code
    ?? (typeof parsed?.error === 'string' ? parsed.error : undefined);
  const trimmedRaw = rawText.trimStart();
  const isRawStructuredOrHtml =
    trimmedRaw.startsWith('{') || trimmedRaw.startsWith('[') || trimmedRaw.startsWith('<');
  const rawMessage =
    (typeof nestedError?.message === 'string' && nestedError.message)
    || (typeof parsed?.message === 'string' && parsed.message)
    || (typeof parsed?.detail === 'string' && parsed.detail)
    || (typeof parsed?.error === 'string' && parsed.error)
    || (!parsed && rawText && !isRawStructuredOrHtml ? rawText : '');
  const normalizedCode = normalizeUpstreamCode(rawCode, defaults.code);
  const code =
    response.status === 404 && (normalizedCode === 'MODEL_NOT_FOUND' || normalizedCode === 'NOT_FOUND')
      ? defaults.code
      : normalizedCode;
  const detail = sanitizeUpstreamText(rawMessage) || defaults.fallbackMessage;
  return new Denied(defaults.status, code, { detail });
}

const VIDEO_MODEL_RE = /happywan|seedance|kling|minimax-h3|magi|pixverse|wan\d|wan-/i;
const AUDIO_MODEL_RE = /tts|elevenlabs|music|speech|sfx|audio/i;
const TEXT_MODEL_RE = /gemini|deepseek|gpt-4|gpt-5|claude|qwen/i;

const CLOUD_MODEL_ALIASES: Record<string, string> = {
  'happywan-i2v': 'happywan',
  'happywan-t2v': 'happywan',
  'happywan-flf': 'happywan',
  'happywan-ref2v': 'happywan',
  'happywan-lite': 'happywan',
  'alibaba/happywan/image-to-video': 'happywan',
  'alibaba/happywan/text-to-video': 'happywan',
  'minimax/h3/image-to-video': 'minimax-h3',
  'minimax/h3/text-to-video': 'minimax-h3',
  'minimax/h3-developer/image-to-video': 'minimax-h3',
  'minimax/h3-developer/text-to-video': 'minimax-h3',
  'sand-ai/magi-2/image-to-video': 'magi-2',
  'sand-ai/magi-2/text-to-video': 'magi-2',
  'nano-banana-3-t2i': 'nano-banana-3',
  'nano-banana-3-edit': 'nano-banana-3',
  'google/nano-banana-3/text-to-image': 'nano-banana-3',
  'google/nano-banana-3/edit': 'nano-banana-3',
  'openai/gpt-image-2.5-flare/text-to-image': 'gpt-image-2.6-flare',
  'openai/gpt-image-2.5-flare/edit': 'gpt-image-2.6-flare',
  'openai/gpt-image-2.6-flare/text-to-image': 'gpt-image-2.6-flare',
  'seedream-5.0-lite': 'seedream-5.0-flash',
  'doubao-seedance-2-5-flash': 'doubao-seedance-2-5-flash-261115',
};

export function normalizeCloudMediaModel(raw: string): string {
  const bare = raw.trim().replace(/^opendesign:/, '');
  return CLOUD_MODEL_ALIASES[bare.toLowerCase()] ?? bare;
}

function inferModality(spec: z.infer<typeof mediaInput>, bareModel: string): 'image' | 'video' | 'audio' | 'text' {
  const nt = (spec.nodeType ?? '').trim().toLowerCase();
  if (nt === 'video' || nt === 'image' || nt === 'audio' || nt === 'text') return nt;
  if (nt === 'script') return 'text';
  const mode = (spec.mode ?? '').trim().toLowerCase();
  if (mode.includes('video')) return 'video';
  if (mode.includes('speech') || mode.includes('music') || mode.includes('sfx') || mode.includes('audio')) return 'audio';
  if (mode.includes('image')) return 'image';
  if (mode === 'chat' || mode === 'director') return 'text';
  if (TEXT_MODEL_RE.test(bareModel) && !/gpt-image/i.test(bareModel)) return 'text';
  if (spec.durationSec !== undefined && !AUDIO_MODEL_RE.test(bareModel)) return 'video';
  if (AUDIO_MODEL_RE.test(bareModel)) return 'audio';
  if (VIDEO_MODEL_RE.test(bareModel)) return 'video';
  return 'image';
}

function normalizeCloudCatalogRow(row: Record<string, unknown>) {
  const rawModel = String(row.model ?? row.id ?? '').trim();
  if (!rawModel) return null;
  const bare = rawModel.replace(/^opendesign:/, '');
  const kind = String(row.kind ?? row.modality ?? '').toLowerCase();
  const modality: 'image' | 'video' | 'audio' | 'text' =
    kind.includes('video')
      ? 'video'
      : kind.includes('audio') || kind.includes('speech') || kind.includes('music')
        ? 'audio'
        : kind.includes('text') || kind.includes('chat')
          ? 'text'
          : 'image';
  const supportedModes =
    modality === 'video'
      ? ['text-to-video', 'image-to-video']
      : modality === 'audio'
        ? kind.includes('music')
          ? ['text-to-music']
          : ['text-to-speech']
        : modality === 'text'
          ? ['chat', 'director']
          : ['text-to-image', 'image-to-image'];
  const caps = (row.capabilities && typeof row.capabilities === 'object' ? row.capabilities : {}) as Record<string, unknown>;
  return {
    id: `opendesign:${bare}`,
    name: String(row.display_name ?? row.name ?? bare),
    displayName: String(row.display_name ?? row.name ?? bare),
    providerId: 'opendesign-account',
    providerKind: 'opendesign-account' as const,
    modality,
    categories: [modality.toUpperCase()],
    description: typeof row.description === 'string' ? row.description : '',
    supportedModes,
    capabilities: {
      ...(Array.isArray(caps.resolutions) ? { resolutions: caps.resolutions } : {}),
      ...(Array.isArray(caps.durations) ? { durations: caps.durations } : {}),
      ...(Array.isArray(caps.ratios) ? { aspectRatios: caps.ratios } : {}),
    },
    source: 'live',
  };
}

const DEFAULT_CLOUD_TEXT_MODELS = [
  {
    id: 'google/gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    displayName: 'Gemini 3.8 Flash',
    providerId: 'opendesign-account',
    providerKind: 'opendesign-account' as const,
    modality: 'text' as const,
    categories: ['LLM', 'FAST'],
    description: 'Fast cloud multimodal reasoning and script generation.',
    supportedModes: ['chat', 'director'],
    source: 'live',
  },
  {
    id: 'deepseek-ai/deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    displayName: 'DeepSeek V4.1 Flash',
    providerId: 'opendesign-account',
    providerKind: 'opendesign-account' as const,
    modality: 'text' as const,
    categories: ['LLM', 'FAST', 'CHINESE'],
    description: 'Fast Chinese & English storyboard and dialogue LLM.',
    supportedModes: ['chat', 'director'],
    source: 'live',
  },
];

export function media(env: NodeJS.ProcessEnv, request = fetch) {
  async function call(actor: WorkspaceActor, path: string, body?: object) {
    const origin = new URL(env.AMR_API_INTERNAL_URL!);
    if (
      origin.href !== origin.origin + '/' ||
      !env.AMR_INTERNAL_TOKEN ||
      !['https:', 'http:'].includes(origin.protocol)
    )
      throw new Denied(503, 'INVALID_AMR');
    let response: Response;
    try {
      response = await request(new URL(standaloneApiPrefix + '/v1/media/' + path, origin), {
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: {
          'x-internal-token': env.AMR_INTERNAL_TOKEN,
          'x-workspace-team-id': actor.workspaceId,
          'x-workspace-member-id': actor.memberId,
          'x-workspace-role': actor.role,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
      });
    } catch {
      throw new Denied(503, 'MEDIA_UNAVAILABLE');
    }
    if (response.status !== 200) {
      if (response.status >= 400 && response.status < 500) {
        throw await parseUpstreamClientError(response);
      }
      await response.body?.cancel();
      throw new Denied(503, 'MEDIA_UNAVAILABLE');
    }
    return response.json();
  }
  return {
    async models(actor: WorkspaceActor) {
      const result = await call(actor, 'models?include_audio=true');
      return z.array(z.object({ model: z.string(), kind: z.string() })).parse(result.models);
    },
    async catalog(actor: WorkspaceActor) {
      const result = await call(actor, 'models?include_audio=true');
      const rawRows = Array.isArray(result?.models) ? (result.models as Record<string, unknown>[]) : [];
      const mediaModels = rawRows.map(normalizeCloudCatalogRow).filter((m): m is NonNullable<typeof m> => m !== null);
      return [...DEFAULT_CLOUD_TEXT_MODELS, ...mediaModels];
    },
    async estimate(actor: WorkspaceActor, data: unknown) {
      const spec = mediaInput.parse(data);
      const bareModel = normalizeCloudMediaModel(spec.model);
      const modality = inferModality(spec, bareModel);
      if (modality === 'text') {
        return 0n;
      }
      const rawResolution =
        spec.resolution ?? (modality === 'image' ? '1K' : modality === 'video' ? '720p' : undefined);
      // MiniMax H3 standard-definition tier is 768p rather than 720p.
      const resolution =
        bareModel === 'minimax-h3' && (!rawResolution || rawResolution.toLowerCase() === '720p')
          ? '768p'
          : rawResolution;
      const isMusicModel = modality === 'audio' && /music/i.test(bareModel);
      const audioText =
        modality === 'audio'
          ? (spec.dialogueText ?? spec.prompt ?? spec.text)?.trim() || undefined
          : undefined;
      const inputCharacters =
        modality === 'audio' && !isMusicModel && audioText
          ? Array.from(audioText).length
          : undefined;
      const duration =
        modality === 'video'
          ? (spec.durationSec ?? 5)
          : isMusicModel
            ? (spec.durationSec ?? 5)
            : spec.durationSec;
      const body: Record<string, unknown> = {
        mode: 'exact',
        model: bareModel,
        ...(resolution ? { resolution } : {}),
        ...(spec.aspectRatio ? { ratio: spec.aspectRatio } : {}),
        ...((modality === 'video' || modality === 'audio') && duration ? { duration } : {}),
        ...(modality === 'image' && resolution ? { size: resolution } : {}),
        ...(modality === 'video' && spec.generateAudio !== undefined
          ? { audio: spec.generateAudio ? 'on' : 'off' }
          : {}),
        ...(inputCharacters ? { input_characters: inputCharacters } : {}),
      };
      const price = await call(actor, 'pricing/estimate', body);
      // 0-credit waivers strictly require exact=true; positive single-point AMR estimates
      // (exact=false, range=false, integer credits > 0) are accepted per media-estimate.ts.
      const validZeroWaiver = price?.exact === true && !price.range && price.credits === 0;
      const validPaidQuote = !price?.range && Number.isSafeInteger(price?.credits) && price.credits > 0;
      if (!validZeroWaiver && !validPaidQuote) {
        throw new Denied(409, 'EXACT_PRICE_REQUIRED');
      }
      return BigInt(price.credits);
    },
  };
}
export type Media = ReturnType<typeof media>;
