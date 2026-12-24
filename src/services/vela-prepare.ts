import { signupRestrictionError } from './amr-error.ts';
import { readInvalidAmrVideoParams } from './amr-video-adaptation.ts';
import { GatewayError, classifyGatewayError } from './model-gateway.ts';

const operations = {
  '/images/generations': 'images.generations',
  '/images/edits': 'images.edits',
  '/videos/tasks': 'videos.tasks',
  '/audio/speech': 'audio.speech',
  '/audio/music': 'audio.music',
  '/audio/sound-effects': 'audio.sound-effects',
  '/audio/generations': 'audio.generations',
  '/3d/tasks': '3d.tasks',
  '/worlds/tasks': 'worlds.tasks',
} as const;

export type VelaMediaEndpoint = keyof typeof operations;
type Operation = typeof operations[VelaMediaEndpoint];
type WireRequest = Record<string, unknown>;

type PreparedRequest = { operation: Operation; request: WireRequest; rule_version: string; provisional?: boolean };
type PrepareOptions = { signal?: AbortSignal; headers: Record<string, string> };
type SubmitOptions = PrepareOptions & { idempotencyKey: string };

/** Structural dependency so public installations do not need the private SDK. */
export interface VelaPrepareClient {
  prepare(
    input: { operation: Operation; request: WireRequest },
    options?: PrepareOptions,
  ): Promise<PreparedRequest>;
  submitPrepared?(prepared: PreparedRequest, options: SubmitOptions): Promise<{ taskId: string }>;
}

function isRecord(value: unknown): value is WireRequest {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sdkErrorCode(details: WireRequest): string | undefined {
  return typeof details.code === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(details.code)
    ? details.code : undefined;
}

function velaGatewayError(details: WireRequest, status: number, rawCode?: string): GatewayError {
  const restriction = signupRestrictionError(status, { error: rawCode, issues: details.issues });
  if (restriction) return restriction;
  const classified = classifyGatewayError({
    rawCode, status,
    retryAfterMs: typeof details.retryAfterMs === 'number' ? details.retryAfterMs : undefined,
  });
  return new GatewayError(classified.code, classified.message, {
    ...classified, status, invalidParams: readInvalidAmrVideoParams(details),
  });
}

/** Preparation may fill absent options, but must preserve supplied values and ordered references. */
function preservesInput(value: unknown, prepared: unknown): boolean {
  if (Array.isArray(value)) {
    return Array.isArray(prepared) && value.length === prepared.length &&
      value.every((item, index) => preservesInput(item, prepared[index]));
  }
  if (isRecord(value)) {
    return isRecord(prepared) && Object.entries(value).every(([key, item]) =>
      item === undefined || (Object.hasOwn(prepared, key) && preservesInput(item, prepared[key])));
  }
  return value === prepared;
}

export async function prepareVelaRequest(
  client: VelaPrepareClient,
  endpoint: VelaMediaEndpoint,
  request: WireRequest,
  { signal, headers }: PrepareOptions,
): Promise<PreparedRequest> {
  const operation = operations[endpoint];
  signal?.throwIfAborted();
  let result;
  try {
    result = await client.prepare({ operation, request: structuredClone(request) }, { signal, headers });
  } catch (error) {
    signal?.throwIfAborted();
    const details = isRecord(error) ? error : {};
    const status = typeof details.status === 'number' ? details.status : 502;
    throw velaGatewayError(details, status, sdkErrorCode(details));
  }
  signal?.throwIfAborted();
  if (result?.operation !== operation || result.provisional || typeof result.rule_version !== 'string' || !result.rule_version.trim()
    || !preservesInput(request, result.request)) {
    throw new GatewayError('provider_error', 'Vela could not confirm the requested generation settings.', { status: 502 });
  }
  return result;
}

/** An ambiguous response after a paid request must never become a fresh submission. */
export async function submitPreparedTask(
  submit: NonNullable<VelaPrepareClient['submitPrepared']>,
  prepared: PreparedRequest,
  options: SubmitOptions,
): Promise<string> {
  options.signal?.throwIfAborted();
  try {
    const receipt = await submit(prepared, options);
    return receipt.taskId;
  } catch (error) {
    const details = isRecord(error) ? error : {};
    const status = typeof details.status === 'number' ? details.status : undefined;
    const rawCode = sdkErrorCode(details);
    if (rawCode === 'checkpoint_failed' && typeof details.taskId === 'string') return details.taskId;
    if (!status || status < 400) {
      throw new GatewayError('request_state_unknown', undefined, { status, outcomeUnknown: true });
    }
    throw velaGatewayError(details, status, rawCode);
  }
}
