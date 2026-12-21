import { z } from 'zod';
import { standaloneApiPrefix } from '../../../../../packages/opentv-shared/api-prefix.ts';
import type { WorkspaceActor } from '../../../../../packages/opentv-shared/cloud-contracts.ts';
import { Denied, id, type DeniedStatus } from './access.ts';

export const node = z.looseObject({ id, data: z.record(z.string(), z.unknown()) });
export const edge = z.looseObject({ source: id, target: id });
export const graphSchema = z.looseObject({
  nodes: z.array(node).default([]),
  edges: z.array(edge).default([]),
});
const mediaInput = z.object({
  model: z.string().min(1).max(256),
  resolution: z.string().min(1).max(32).optional(),
  durationSec: z.number().int().positive().optional(),
  aspectRatio: z.string().optional(),
  generateAudio: z.boolean().optional(),
  batchCount: z.literal(1).optional(),
});

const MAX_UPSTREAM_ERROR_BYTES = 4096;

function sanitizeUpstreamText(raw: string): string {
  return raw
    .replace(/https?:\/\/\S+/gi, '[redacted-url]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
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
      return { status: 401, code: 'MEDIA_UNAUTHORIZED', fallbackMessage: 'Media service authentication failed.' };
    case 402:
      return { status: 402, code: 'INSUFFICIENT_BALANCE', fallbackMessage: 'Insufficient workspace credits for media generation.' };
    case 403:
      return { status: 403, code: 'MEDIA_FORBIDDEN', fallbackMessage: 'Workspace does not have access to the requested media model.' };
    case 404:
      return { status: 404, code: 'MEDIA_MODEL_NOT_FOUND', fallbackMessage: 'Requested media model was not found.' };
    case 409:
      return { status: 409, code: 'MEDIA_CONFLICT', fallbackMessage: 'Media request conflicted with current state.' };
    case 422:
      return { status: 422, code: 'MEDIA_UNPROCESSABLE', fallbackMessage: 'Media request could not be processed.' };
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
  const rawMessage =
    (typeof nestedError?.message === 'string' && nestedError.message)
    || (typeof parsed?.message === 'string' && parsed.message)
    || (typeof parsed?.detail === 'string' && parsed.detail)
    || (typeof parsed?.error === 'string' && parsed.error)
    || (!parsed && rawText ? rawText : '');
  const code = normalizeUpstreamCode(rawCode, defaults.code);
  const detail = sanitizeUpstreamText(rawMessage) || defaults.fallbackMessage;
  return new Denied(defaults.status, code, { detail });
}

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
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: {
          'x-internal-token': env.AMR_INTERNAL_TOKEN,
          'x-workspace-team-id': actor.workspaceId,
          'x-workspace-member-id': actor.memberId,
          'x-workspace-role': actor.role,
          'Content-Type': 'application/json',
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
      const result = await call(actor, 'models');
      return z.array(z.object({ model: z.string(), kind: z.string() })).parse(result.models);
    },
    async estimate(actor: WorkspaceActor, data: unknown) {
      const spec = mediaInput.parse(data);
      const price = await call(actor, 'pricing/estimate', {
        mode: 'exact',
        model: spec.model.replace(/^opendesign:/, ''),
        operation: 'generations',
        ...(spec.resolution ? { resolution: spec.resolution } : {}),
        ratio: spec.aspectRatio,
        duration: spec.durationSec,
        size: spec.durationSec ? undefined : spec.resolution,
        audio: spec.generateAudio === undefined ? undefined : spec.generateAudio ? 'on' : 'off',
      });
      if (price?.exact !== true || price.range || !Number.isSafeInteger(price.credits) || price.credits <= 0) {
        throw new Denied(409, 'EXACT_PRICE_REQUIRED');
      }
      return BigInt(price.credits);
    },
  };
}
export type Media = ReturnType<typeof media>;
