import { apiUrl } from '../../../shared/api-paths';
import { assetMediaUrl } from '../../../shared/asset-library';
import { designRoutes } from '../../../shared/design-project';
import type { SuperAgentArtifact } from '../../../shared/super-agent';
import { gameFetch, gameResourceUrl } from '../gameHostBoundary/api';
import { gamePortalRoot } from '../gameHostBoundary/chrome';
import { appendDownloadParam, safeFilenameSlug } from './ArtifactDeliverableCard';
import { downloadGameFile } from './gameDownload';
import { normalizeMediaUrl, resolveArtifactMediaUrl } from './MediaPreviewLightbox';
import { resolveMotionExportDownloadUrl } from './motionExportUrls';

export type DeliverableDownloadSpec = {
  url: string;
  method: 'GET' | 'POST';
  body?: string;
  headers?: Record<string, string>;
  defaultExtension: string;
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  return {
    dosTime: (hours << 11) | (minutes << 5) | seconds,
    dosDate: ((year - 1980) << 9) | (month << 5) | day,
  };
}

/**
 * Builds a valid ZIP archive using stored (uncompressed) entries and UTF-8 names.
 * Media deliverables (PNG/JPG/WebP/MP4/MP3/WAV) are already compressed, so Store
 * mode produces valid archives instantaneously on the client with zero dependencies.
 */
export function buildStoredZip(
  files: ReadonlyArray<{ name: string; data: Uint8Array | string }>,
  now = new Date(),
): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder();
  const entries = files.map(file => {
    const name = encoder.encode(file.name);
    const data = typeof file.data === 'string' ? encoder.encode(file.data) : file.data;
    return { name, data, crc: crc32(data) };
  });

  const { dosTime, dosDate } = dosDateTime(now);
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 filename flag
    local.setUint16(8, 0, true); // Store (no compression)
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, entry.crc, true);
    local.setUint32(18, entry.data.length, true);
    local.setUint32(22, entry.data.length, true);
    local.setUint16(26, entry.name.length, true);
    local.setUint16(28, 0, true);
    chunks.push(new Uint8Array(local.buffer), entry.name, entry.data);

    const dir = new DataView(new ArrayBuffer(46));
    dir.setUint32(0, 0x02014b50, true);
    dir.setUint16(4, 20, true);
    dir.setUint16(6, 20, true);
    dir.setUint16(8, 0x0800, true);
    dir.setUint16(10, 0, true);
    dir.setUint16(12, dosTime, true);
    dir.setUint16(14, dosDate, true);
    dir.setUint32(16, entry.crc, true);
    dir.setUint32(20, entry.data.length, true);
    dir.setUint32(24, entry.data.length, true);
    dir.setUint16(28, entry.name.length, true);
    dir.setUint32(42, offset, true);
    central.push(new Uint8Array(dir.buffer), entry.name);

    offset += 30 + entry.name.length + entry.data.length;
  }

  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);

  const parts = [...chunks, ...central, new Uint8Array(end.buffer)];
  const totalBytes = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(new ArrayBuffer(totalBytes));
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/ogg': 'ogg',
  'audio/mp4': 'm4a',
  'audio/aac': 'm4a',
  'audio/flac': 'flac',
  'model/gltf-binary': 'glb',
  'model/gltf+json': 'gltf',
  'text/html': 'html',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/json': 'json',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
};

function defaultExtensionForKind(kind: SuperAgentArtifact['kind']): string {
  switch (kind) {
    case 'asset-image':
      return 'png';
    case 'asset-video':
    case 'motion-export':
      return 'mp4';
    case 'asset-audio':
      return 'mp3';
    case 'asset-3d':
      return 'glb';
    case 'design-project':
      return 'html';
    case 'brand-kit':
      return 'zip';
    default:
      return 'bin';
  }
}

export function resolveDeliverableDownloadSpec(
  artifact: SuperAgentArtifact,
  options: { cloud?: boolean } = {},
): DeliverableDownloadSpec | null {
  const cloud = options.cloud ?? false;

  if (artifact.kind === 'motion-export') {
    const url = resolveMotionExportDownloadUrl(artifact, cloud);
    return url ? { url, method: 'GET', defaultExtension: 'mp4' } : null;
  }

  if (artifact.kind === 'workspace-file') {
    const url = normalizeMediaUrl(artifact.downloadUrl);
    if (!url) return null;
    const ext = extractExtension(artifact.filePath ?? artifact.title) || 'bin';
    return { url, method: 'GET', defaultExtension: ext };
  }

  if (
    artifact.kind === 'asset-image'
    || artifact.kind === 'asset-video'
    || artifact.kind === 'asset-audio'
    || artifact.kind === 'asset-3d'
  ) {
    const libraryUrl = artifact.assetId && artifact.versionId
      ? assetMediaUrl(artifact.assetId, artifact.versionId)
      : null;
    const direct = normalizeMediaUrl(artifact.downloadUrl)
      || (artifact.kind === 'asset-3d'
        ? normalizeMediaUrl(artifact.url || libraryUrl)
        : resolveArtifactMediaUrl(artifact));
    if (!direct) return null;
    const url = artifact.downloadUrl ? direct : appendDownloadParam(direct);
    return {
      url,
      method: 'GET',
      defaultExtension: defaultExtensionForKind(artifact.kind),
    };
  }

  if (artifact.kind === 'brand-kit' && artifact.kitId) {
    const url = gameResourceUrl(apiUrl(`brand-kits/${encodeURIComponent(artifact.kitId)}/files/package.zip`));
    return url ? { url, method: 'GET', defaultExtension: 'zip' } : null;
  }

  if (artifact.kind === 'design-project' && artifact.projectId) {
    return {
      url: gameResourceUrl(designRoutes.exportProject(artifact.projectId)),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'html', filePath: artifact.entry ?? null }),
      defaultExtension: 'html',
    };
  }

  return null;
}

function extractExtension(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().split(/[?#]/)[0];
  const base = cleaned.split('/').pop() ?? cleaned;
  const match = /\.([a-z0-9]{1,8})$/i.exec(base);
  return match ? match[1].toLowerCase() : null;
}

function parseDispositionFilename(disposition: string): string | null {
  const utf8Match = /filename\*=UTF-8''([^;\s]+)/i.exec(disposition);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1]);
    } catch {
      // fail-open: malformed percent-encoding in Content-Disposition falls back to plain filename
    }
  }
  const plainMatch = /filename="([^"]+)"/i.exec(disposition);
  return plainMatch?.[1] ?? null;
}

function extensionFromContentType(contentType: string | null): string | null {
  if (!contentType) return null;
  const mime = contentType.split(';')[0]?.trim().toLowerCase();
  if (!mime) return null;
  return MIME_TO_EXT[mime] ?? null;
}

function sanitizeZipSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^\.+|\.+$/g, '')
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

function buildEntryFilename(
  artifact: SuperAgentArtifact,
  spec: DeliverableDownloadSpec,
  res: Response,
  usedNames: Set<string>,
): string {
  const dispositionName = parseDispositionFilename(res.headers.get('content-disposition') ?? '');
  const headerExt = extractExtension(dispositionName) || extensionFromContentType(res.headers.get('content-type'));
  const existingExt = extractExtension(artifact.filePath) || extractExtension(artifact.title);
  const ext = headerExt || existingExt || spec.defaultExtension;

  const rawTitle = (artifact.title || dispositionName || artifact.id).trim();
  const stemWithoutExt = rawTitle.replace(/\.[a-z0-9]{1,8}$/i, '');
  const stem = sanitizeZipSegment(stemWithoutExt, safeFilenameSlug(artifact.id, 'item'));

  let candidate = `${stem}.${ext}`;
  let suffix = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${stem}-${suffix}.${ext}`;
    suffix += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

const MAX_CONCURRENT_FETCHES = 4;

export type KitZipBuildResult = {
  filename: string;
  blob: Blob;
  includedCount: number;
  failedCount: number;
};

export async function buildDeliverableKitZip(
  artifacts: readonly SuperAgentArtifact[],
  options: { kitTitle: string; cloud?: boolean },
): Promise<KitZipBuildResult> {
  const seenIds = new Set<string>();
  const targets: Array<{ artifact: SuperAgentArtifact; spec: DeliverableDownloadSpec }> = [];

  for (const artifact of artifacts) {
    if (seenIds.has(artifact.id)) continue;
    seenIds.add(artifact.id);
    if (
      artifact.kind === 'workspace-file'
      && (artifact.filePath ?? artifact.title).toLowerCase().endsWith('.zip')
    ) {
      continue;
    }
    const spec = resolveDeliverableDownloadSpec(artifact, { cloud: options.cloud });
    if (spec) {
      targets.push({ artifact, spec });
    }
  }

  if (targets.length === 0) {
    throw new Error('No downloadable files in this kit');
  }

  const results: Array<{ artifact: SuperAgentArtifact; spec: DeliverableDownloadSpec; res: Response; bytes: Uint8Array } | null> =
    Array.from({ length: targets.length }, () => null);
  let lastError: Error | null = null;
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < targets.length) {
      const idx = nextIndex;
      nextIndex += 1;
      const { artifact, spec } = targets[idx];
      try {
        const res = await gameFetch(spec.url, {
          method: spec.method,
          ...(spec.headers ? { headers: spec.headers } : {}),
          ...(spec.body ? { body: spec.body } : {}),
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const buffer = await res.arrayBuffer();
        results[idx] = { artifact, spec, res, bytes: new Uint8Array(buffer) };
      } catch (error) {
        lastError = error instanceof Error ? error : new Error('Download failed');
      }
    }
  }

  const workerCount = Math.min(MAX_CONCURRENT_FETCHES, targets.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const folderSlug = sanitizeZipSegment(options.kitTitle, 'deliverable-kit');
  const usedNames = new Set<string>();
  const zipEntries: Array<{ name: string; data: Uint8Array }> = [];
  let failedCount = 0;

  for (const item of results) {
    if (!item) {
      failedCount += 1;
      continue;
    }
    const entryFilename = buildEntryFilename(item.artifact, item.spec, item.res, usedNames);
    zipEntries.push({
      name: `${folderSlug}/${entryFilename}`,
      data: item.bytes,
    });
  }

  if (zipEntries.length === 0) {
    throw lastError ?? new Error('Download failed');
  }

  const zipBytes = buildStoredZip(zipEntries);
  const filename = `${safeFilenameSlug(options.kitTitle, 'deliverable-kit')}.zip`;
  return {
    filename,
    blob: new Blob([zipBytes], { type: 'application/zip' }),
    includedCount: zipEntries.length,
    failedCount,
  };
}

export async function downloadDeliverableKitZip(
  artifacts: readonly SuperAgentArtifact[],
  options: { kitTitle: string; cloud?: boolean },
): Promise<{ filename: string; includedCount: number; failedCount: number }> {
  const root = gamePortalRoot();
  const result = await buildDeliverableKitZip(artifacts, options);
  if (!root.isConnected) {
    throw new DOMException('Download cancelled', 'AbortError');
  }
  const href = URL.createObjectURL(result.blob);
  downloadGameFile(href, result.filename, root);
  setTimeout(() => URL.revokeObjectURL(href), 1500);
  return {
    filename: result.filename,
    includedCount: result.includedCount,
    failedCount: result.failedCount,
  };
}
