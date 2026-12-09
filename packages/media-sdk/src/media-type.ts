/**
 * Pure-JS magic-byte media sniffer (zero Node Buffer / native dependencies).
 *
 * Upload MIME allowlist mirrors `core/amr` `services/api/src/media/upload-input.ts`.
 */

import type { UploadMediaKind } from './types.ts';

export const AMR_UPLOAD_MEDIA_KINDS: Readonly<Record<string, UploadMediaKind>> = Object.freeze({
  'image/webp': 'image',
  'image/jpeg': 'image',
  'image/png': 'image',
  'audio/wav': 'audio',
  'audio/mpeg': 'audio',
  'video/mp4': 'video',
  'video/quicktime': 'video',
});

export const SUPPORTED_UPLOAD_MIME_TYPES = Object.freeze([
  'image/webp',
  'image/jpeg',
  'image/png',
  'audio/wav',
  'audio/mpeg',
  'video/mp4',
  'video/quicktime',
] as const);

const MiB = 1024 * 1024;

export const AMR_DEFAULT_UPLOAD_LIMITS: Readonly<Record<UploadMediaKind, number>> = Object.freeze({
  image: 30 * MiB,
  audio: 15 * MiB,
  video: 200 * MiB,
});

export type DetectedMediaType = {
  readonly mimeType: string;
  readonly extension: string;
};

function readAscii(bytes: Uint8Array, start: number, end: number): string {
  let out = '';
  const limit = Math.min(bytes.byteLength, end);
  for (let i = start; i < limit; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function bytesStartWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.byteLength < signature.length) return false;
  for (let i = 0; i < signature.length; i++) {
    if (bytes[i] !== signature[i]) return false;
  }
  return true;
}

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx']);
const HEIF_BRANDS = new Set(['mif1', 'msf1', 'heif', 'heim', 'heis', 'hevm', 'hevs']);

/** Detect common image, video, audio, and 3D binary formats directly from file header magic bytes. */
export function detectMediaType(bytes: Uint8Array, hintContentType?: string): DetectedMediaType | undefined {
  if (bytes.byteLength < 4) return undefined;

  // GLB (binary glTF 2.0): magic "glTF" (0x67 0x6C 0x54 0x46)
  if (bytesStartWith(bytes, [0x67, 0x6c, 0x54, 0x46])) {
    return { mimeType: 'model/gltf-binary', extension: 'glb' };
  }
  // PNG
  if (bytesStartWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mimeType: 'image/png', extension: 'png' };
  }
  // JPEG
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: 'image/jpeg', extension: 'jpg' };
  }
  // RIFF -> WEBP or WAVE
  const head4 = readAscii(bytes, 0, 4);
  if (head4 === 'RIFF' && bytes.byteLength >= 12) {
    const sub4 = readAscii(bytes, 8, 12);
    if (sub4 === 'WEBP') return { mimeType: 'image/webp', extension: 'webp' };
    if (sub4 === 'WAVE') return { mimeType: 'audio/wav', extension: 'wav' };
  }
  // GIF87a / GIF89a
  if (bytes.byteLength >= 6) {
    const gif = readAscii(bytes, 0, 6);
    if (gif === 'GIF87a' || gif === 'GIF89a') {
      return { mimeType: 'image/gif', extension: 'gif' };
    }
  }
  // BMP
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { mimeType: 'image/bmp', extension: 'bmp' };
  }
  // TIFF (little-endian II*\0 or big-endian MM\0*)
  if (
    bytesStartWith(bytes, [0x49, 0x49, 0x2a, 0x00])
    || bytesStartWith(bytes, [0x4d, 0x4d, 0x00, 0x2a])
  ) {
    return { mimeType: 'image/tiff', extension: 'tiff' };
  }
  // ISO BMFF (`ftyp`): AVIF, HEIC/HEIF, MOV, MP4, M4A
  if (bytes.byteLength >= 12 && readAscii(bytes, 4, 8) === 'ftyp') {
    const brand = readAscii(bytes, 8, 12);
    const scanHeader = readAscii(bytes, 8, Math.min(bytes.byteLength, 64));
    if (brand === 'avif' || brand === 'avis' || (brand === 'mif1' && scanHeader.includes('avif'))) {
      return { mimeType: 'image/avif', extension: 'avif' };
    }
    if (HEIC_BRANDS.has(brand)) return { mimeType: 'image/heic', extension: 'heic' };
    if (HEIF_BRANDS.has(brand)) return { mimeType: 'image/heif', extension: 'heif' };
    if (brand === 'qt  ') return { mimeType: 'video/quicktime', extension: 'mov' };
    if (hintContentType?.startsWith('audio/') || brand === 'M4A ') {
      return { mimeType: 'audio/mp4', extension: 'm4a' };
    }
    return { mimeType: 'video/mp4', extension: 'mp4' };
  }
  // EBML (WebM / Matroska)
  if (bytesStartWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
    return hintContentType?.startsWith('audio/')
      ? { mimeType: 'audio/webm', extension: 'webm' }
      : { mimeType: 'video/webm', extension: 'webm' };
  }
  // OGG
  if (head4 === 'OggS') return { mimeType: 'audio/ogg', extension: 'ogg' };
  // FLAC
  if (head4 === 'fLaC') return { mimeType: 'audio/flac', extension: 'flac' };
  // ADTS AAC (layer bits == 00; distinct from MP3 frames)
  if (bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) {
    return { mimeType: 'audio/aac', extension: 'aac' };
  }
  // MP3 (ID3 tag or MPEG frame sync)
  if (readAscii(bytes, 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) {
    return { mimeType: 'audio/mpeg', extension: 'mp3' };
  }
  // ZIP (also covers USDZ / packaged artifacts)
  if (bytesStartWith(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    if (hintContentType === 'model/vnd.usdz+zip') {
      return { mimeType: 'model/vnd.usdz+zip', extension: 'usdz' };
    }
    return { mimeType: 'application/zip', extension: 'zip' };
  }
  // FBX binary ("Kaydara FBX Binary")
  if (bytes.byteLength >= 18 && readAscii(bytes, 0, 18) === 'Kaydara FBX Binary') {
    return { mimeType: 'application/octet-stream', extension: 'fbx' };
  }
  // SVG text sniff
  const textHead = readAscii(bytes, 0, Math.min(bytes.byteLength, 256)).trimStart();
  if (textHead.startsWith('<svg') || (textHead.startsWith('<?xml') && textHead.includes('<svg'))) {
    return { mimeType: 'image/svg+xml', extension: 'svg' };
  }
  // PLY (Gaussian splat / point cloud)
  if (textHead.startsWith('ply\n') || textHead.startsWith('ply\r\n')) {
    return { mimeType: 'application/x-ply', extension: 'ply' };
  }

  return undefined;
}

/** Detect an AMR-upload-supported MIME type directly from bytes. */
export function detectUploadMime(bytes: Uint8Array): string | undefined {
  const detected = detectMediaType(bytes);
  if (!detected) return undefined;
  return Object.hasOwn(AMR_UPLOAD_MEDIA_KINDS, detected.mimeType) ? detected.mimeType : undefined;
}

export function uploadKindForMime(mimeType: string): UploadMediaKind | undefined {
  const normalized = mimeType.trim().toLowerCase().split(';')[0]?.trim() ?? '';
  return Object.hasOwn(AMR_UPLOAD_MEDIA_KINDS, normalized)
    ? AMR_UPLOAD_MEDIA_KINDS[normalized]
    : undefined;
}

export function extensionForContentType(contentType: string | undefined): string {
  const normalized = contentType?.trim().toLowerCase().split(';')[0]?.trim() ?? '';
  switch (normalized) {
    case 'image/png': return 'png';
    case 'image/jpeg': return 'jpg';
    case 'image/webp': return 'webp';
    case 'image/gif': return 'gif';
    case 'image/svg+xml': return 'svg';
    case 'image/avif': return 'avif';
    case 'video/mp4': return 'mp4';
    case 'video/quicktime': return 'mov';
    case 'video/webm': return 'webm';
    case 'audio/mpeg': return 'mp3';
    case 'audio/wav': return 'wav';
    case 'audio/mp4': return 'm4a';
    case 'audio/aac': return 'aac';
    case 'audio/ogg': return 'ogg';
    case 'audio/flac': return 'flac';
    case 'model/gltf-binary': return 'glb';
    case 'model/vnd.usdz+zip': return 'usdz';
    case 'application/zip': return 'zip';
    default: return 'bin';
  }
}
