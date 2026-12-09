/**
 * Canonical parameter taxonomy, tier classification, and formatting helpers.
 *
 * Aligned 1:1 with OpenGame's `@openmotion/multimodal-models` & `shared/generation-options.ts`
 * so Studio UIs, Cloud services, and Agent/MCP tools share one canonical vocabulary with zero deps.
 */

import type { MediaModality, MediaModelKind } from '../types.ts';
import type { CapabilityFieldTier, CapabilityFieldType } from './types.ts';

const WIRE_TO_STANDARD_KEY: Readonly<Record<string, string>> = Object.freeze({
  prompt: 'prompt',
  text: 'prompt',
  negative_prompt: 'negativePrompt',
  optimize_prompt: 'promptExtend',
  prompt_optimization_mode: 'promptExtend',
  thinking_level: 'thinkingLevel',
  web_search: 'webSearch',
  image_search: 'webSearch',
  seed: 'seed',
  n: 'count',
  output_format: 'outputFormat',
  format: 'outputFormat',
  result_format: 'outputFormat',
  out_format: 'outputFormat',
  moderation: 'moderation',
  watermark: 'watermark',
  aspect_ratio: 'aspectRatio',
  ratio: 'aspectRatio',
  resolution: 'resolution',
  size: 'size',
  quality: 'quality',
  complexity: 'quality',
  background: 'background',
  style: 'style',
  mask_asset_id: 'maskImage',
  markup_asset_id: 'maskImage',
  duration: 'duration',
  duration_seconds: 'duration',
  music_length_ms: 'duration',
  generate_audio: 'generateAudio',
  return_last_frame: 'returnLastFrame',
  frame_count: 'frameCount',
  frame_duration_ms: 'frameDurationMs',
  voice: 'voice',
  language_code: 'language',
  speed: 'speed',
  speech_rate: 'speed',
  loudness_rate: 'volume',
  stability: 'stability',
  similarity_boost: 'similarityBoost',
  sample_rate: 'sampleRate',
  force_instrumental: 'instrumental',
  loop: 'loop',
  face_count: 'quality',
  face_limit: 'quality',
  face_level: 'quality',
  tex_res: 'resolution',
  texture_size: 'resolution',
});

const PRIMARY_STANDARD_KEYS_BY_MODALITY: Readonly<Record<MediaModality, readonly string[]>> = Object.freeze({
  image: ['aspectRatio', 'resolution', 'size', 'quality', 'count', 'background'],
  video: ['aspectRatio', 'resolution', 'duration', 'generateAudio'],
  audio: ['voice', 'duration', 'instrumental', 'language'],
  '3d': ['quality', 'outputFormat'],
  world: ['quality', 'outputFormat'],
});

const PRIMARY_WIRE_OVERRIDES_BY_MODALITY: Readonly<Record<MediaModality, ReadonlySet<string>>> = Object.freeze({
  image: new Set(['aspect_ratio', 'resolution', 'size', 'quality', 'background']),
  video: new Set(['ratio', 'resolution', 'duration', 'generate_audio']),
  audio: new Set(['voice', 'duration', 'music_length_ms', 'duration_seconds', 'force_instrumental', 'loop']),
  '3d': new Set(['face_count', 'face_limit', 'face_level', 'enable_pbr', 'pbr', 'result_format', 'out_format', 'format', 'tex_res']),
  world: new Set(['returnDepth', 'seed']),
});

const EXPLICIT_LABELS: Readonly<Record<string, string>> = Object.freeze({
  aspect_ratio: 'Aspect ratio',
  ratio: 'Aspect ratio',
  resolution: 'Resolution',
  size: 'Size',
  quality: 'Quality',
  background: 'Background',
  output_format: 'Output format',
  format: 'Format',
  result_format: 'Output format',
  out_format: 'Output format',
  duration: 'Duration (seconds)',
  duration_seconds: 'Duration (seconds)',
  music_length_ms: 'Music length (ms)',
  generate_audio: 'Generate audio',
  return_last_frame: 'Return last frame',
  omni_reference_task_type: 'Reference task type',
  voice: 'Speech voice',
  force_instrumental: 'Instrumental only',
  loop: 'Seamless loop',
  prompt_influence: 'Prompt influence',
  audio_params: 'Audio parameters',
  voice_settings: 'Voice settings',
  speech_rate: 'Speech rate',
  loudness_rate: 'Loudness rate',
  sample_rate: 'Sample rate',
  similarity_boost: 'Similarity boost',
  use_speaker_boost: 'Speaker boost',
  language_code: 'Language',
  thinking_level: 'Thinking level',
  web_search: 'Web search',
  image_search: 'Image search',
  optimize_prompt: 'Optimize prompt',
  prompt_optimization_mode: 'Prompt optimization',
  negative_prompt: 'Negative prompt',
  frame_count: 'Frame count',
  frame_duration_ms: 'Frame duration (ms)',
  mask_asset_id: 'Mask image asset',
  markup_asset_id: 'Markup image asset',
  n: 'Output count',
  top_p: 'Top P',
  face_count: 'Target face count',
  face_limit: 'Face limit',
  face_level: 'Mesh density',
  enable_pbr: 'Enable PBR maps',
  pbr: 'Enable PBR maps',
  tex_res: 'Texture resolution',
  tex_fmt: 'Texture format',
  original_model_task_id: 'Source 3D task ID',
  original_model_artifact: 'Source artifact',
});

export function mapWireKeyToStandard(wireKey: string): string | undefined {
  return WIRE_TO_STANDARD_KEY[wireKey.trim().toLowerCase()];
}

export function classifyParameterTier(
  modality: MediaModality,
  wireKey: string,
  standardKey?: string,
): CapabilityFieldTier {
  const normalized = wireKey.trim();
  if (PRIMARY_WIRE_OVERRIDES_BY_MODALITY[modality].has(normalized)) {
    return 'primary';
  }
  const std = standardKey ?? mapWireKeyToStandard(normalized);
  // Keep `n` and `complexity` advanced unless explicitly surfaced as primary; `quality` is primary.
  if (normalized === 'complexity' || normalized === 'n') {
    return 'advanced';
  }
  if (std && PRIMARY_STANDARD_KEYS_BY_MODALITY[modality].includes(std)) {
    return 'primary';
  }
  return 'advanced';
}

export function humanizeParameterKey(key: string): string {
  if (Object.hasOwn(EXPLICIT_LABELS, key)) {
    return EXPLICIT_LABELS[key];
  }
  return key
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim()
    .replace(/\b\w/g, ch => ch.toUpperCase())
    .replace(/\bUrl\b/g, 'URL')
    .replace(/\bUrls\b/g, 'URLs')
    .replace(/\bPbr\b/g, 'PBR')
    .replace(/\bUv\b/g, 'UV')
    .replace(/\bAo\b/g, 'AO')
    .replace(/\bMs\b/g, 'ms')
    .replace(/\bId\b/g, 'ID')
    .replace(/\bIds\b/g, 'IDs');
}

export function formatResolutionLabel(text: string): string {
  return /^\d+(?:\.\d+)?k$/i.test(text) ? text.toUpperCase() : text;
}

export function sortResolutions(values: readonly string[]): string[] {
  return [...values]
    .map((value, idx) => {
      const match = /^(\d+)p$/i.exec(value);
      return { value, idx, rank: match ? Number(match[1]) : Number.POSITIVE_INFINITY };
    })
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map(item => item.value);
}

const QUALITY_CHOICE_ORDER = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export function sortQualityValues(values: readonly string[]): string[] {
  return [...values].sort((a, b) => {
    const ia = QUALITY_CHOICE_ORDER.indexOf(a as (typeof QUALITY_CHOICE_ORDER)[number]);
    const ib = QUALITY_CHOICE_ORDER.indexOf(b as (typeof QUALITY_CHOICE_ORDER)[number]);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return 0;
  });
}

export function canonicalModelKind(rawKind: string): MediaModelKind {
  switch (rawKind) {
    case '3d':
    case '3d_generations':
      return '3d_generations';
    case 'world':
    case 'world_generations':
      return 'world_generations';
    case 'video':
      return 'video';
    case 'audio_speech':
      return 'audio_speech';
    case 'audio_music':
      return 'audio_music';
    case 'audio_sound_effects':
      return 'audio_sound_effects';
    case 'image':
    default:
      return 'image';
  }
}

export function modalityForKind(kind: MediaModelKind): MediaModality {
  switch (kind) {
    case 'image':
      return 'image';
    case 'video':
      return 'video';
    case 'audio_speech':
    case 'audio_music':
    case 'audio_sound_effects':
      return 'audio';
    case '3d_generations':
      return '3d';
    case 'world_generations':
      return 'world';
  }
}

export function inferJsonSchemaFieldType(
  schema: Record<string, unknown>,
  enumValues?: readonly (string | number | boolean)[],
): CapabilityFieldType {
  if (enumValues && enumValues.length > 0 && schema.type !== 'boolean') {
    return 'enum';
  }
  const rawType = Array.isArray(schema.type)
    ? schema.type.find(t => typeof t === 'string' && t !== 'null')
    : schema.type;
  switch (rawType) {
    case 'integer':
      return 'integer';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'object':
      return 'object';
    case 'array':
      return 'array';
    case 'string':
    default:
      return 'string';
  }
}
