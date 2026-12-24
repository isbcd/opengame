import type { GatewaySubmitInput } from './model-gateway.ts';

const VIDEO_PARAMETER_NAMES = new Set<string>([
  'ratio',
  'resolution',
  'duration',
  'generate_audio',
  'images',
  'videos',
  'seed',
  'watermark',
  'output_format',
  'omni_reference_task_type',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function readInvalidAmrVideoParams(
  body: Record<string, unknown>,
  error?: Record<string, unknown>,
): string[] {
  const params = new Set<string>();
  const add = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const key = raw.trim().toLowerCase();
    if (VIDEO_PARAMETER_NAMES.has(key)) params.add(key);
  };
  add(error?.param);
  add(body.param);
  add(body.invalidParam);
  const issues = Array.isArray(body.issues)
    ? body.issues
    : Array.isArray(error?.issues)
      ? error.issues
      : [];
  for (const issue of issues) {
    if (!isRecord(issue)) continue;
    add(Array.isArray(issue.path) ? issue.path[0] : issue.path);
    add(issue.param);
    add(issue.field);
  }
  return [...params];
}

/** Keep reference order, repeated assets, and explicit roles intact for validation by Vela. */
export function buildAmrVideoSubmitPayload(
  input: GatewaySubmitInput,
  parameters: Record<string, unknown>,
): Record<string, unknown> {
  const images = input.inputs.map((entry) => ({
    asset_id: entry.remoteAssetId,
    role: entry.role ?? (input.inputs.length === 1 ? 'first_frame' : 'reference'),
  }));
  return {
    ...parameters,
    model: input.modelId,
    prompt: input.prompt,
    ...(images.length ? { images } : {}),
  };
}
