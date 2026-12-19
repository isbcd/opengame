import { createHash, randomUUID } from 'node:crypto';
import type { ManifestFileEntry } from '../db/types.ts';
import type { AgentShelf } from '../write/agent-snapshot.ts';
import { ShelfError, type ShelfClient, type ShelfFile, type ShelfReadResult, type ShelfWriteResult, type WireFile } from './client.ts';

interface StoredRevision {
  files: Map<string, ManifestFileEntry>;
}

/**
 * In-process CAS Shelf implementation used only when `SHELF_BASE_URL` is unset
 * (local `dev:cloud` and unit tests). Cloud/EKS deployments always use `ShelfClient`
 * pointed at `SHELF_BASE_URL`.
 */
export class InMemoryShelfClient {
  private readonly blobs = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  private readonly projects = new Map<string, StoredRevision[]>();
  private readonly idempotency = new Map<string, ShelfWriteResult>();

  async headBlob({ sha256 }: { sha256: string }): Promise<boolean> {
    return this.blobs.has(sha256.toLowerCase());
  }

  async uploadBlob({ sha256, body, contentType }: { sha256: string; body: Uint8Array; contentType?: string }): Promise<void> {
    const key = sha256.toLowerCase();
    this.blobs.set(key, { bytes: Uint8Array.from(body), ...(contentType && { contentType }) });
  }

  private storeFile(file: ShelfFile | WireFile): ManifestFileEntry {
    if ('data' in file) {
      const bytes = typeof file.data === 'string' ? Buffer.from(file.data, 'utf8') : Uint8Array.from(file.data);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      this.blobs.set(sha256, { bytes, ...(file.contentType && { contentType: file.contentType }) });
      return {
        path: file.path,
        blobSha256: sha256,
        sizeBytes: bytes.byteLength,
        ...(file.contentType && { contentType: file.contentType }),
      };
    }
    if (file.dataBase64 !== undefined) {
      const bytes = Buffer.from(file.dataBase64, 'base64');
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      this.blobs.set(sha256, { bytes, ...(file.contentType && { contentType: file.contentType }) });
      return {
        path: file.path,
        blobSha256: sha256,
        sizeBytes: bytes.byteLength,
        ...(file.contentType && { contentType: file.contentType }),
      };
    }
    const sha = file.blobSha256!.toLowerCase();
    const existing = this.blobs.get(sha);
    if (!existing) throw new ShelfError(404, 'not_found', 'Blob not found');
    return {
      path: file.path,
      blobSha256: sha,
      sizeBytes: existing.bytes.byteLength,
      ...(file.contentType || existing.contentType ? { contentType: file.contentType ?? existing.contentType } : {}),
    };
  }

  async createProject({ requestId, files = [], wireFiles = [] }: {
    requestId: string;
    title: string;
    scopePath?: string;
    files?: readonly ShelfFile[];
    wireFiles?: readonly WireFile[];
  }): Promise<ShelfWriteResult> {
    const cached = this.idempotency.get(`create:${requestId}`);
    if (cached) return cached;
    const projectId = `shelf_${randomUUID().replaceAll('-', '')}`;
    const map = new Map<string, ManifestFileEntry>();
    for (const file of files) map.set(file.path, this.storeFile(file));
    for (const file of wireFiles) map.set(file.path, this.storeFile(file));
    this.projects.set(projectId, [{ files: map }]);
    const receipt = { projectId, revision: '1' };
    this.idempotency.set(`create:${requestId}`, receipt);
    return receipt;
  }

  async commitEntry(input: Parameters<AgentShelf['commitEntry']>[0]): Promise<ShelfWriteResult> {
    await input.beforePost();
    return this.commit({
      projectId: input.projectId,
      requestId: input.requestId,
      baseRevision: input.baseRevision,
      puts: [{ path: input.path, data: input.content, contentType: 'text/html; charset=utf-8' }],
    });
  }

  async commit({ projectId, requestId, baseRevision, puts = [], wirePuts = [], deletes = [] }: {
    projectId: string;
    requestId: string;
    baseRevision: string;
    puts?: readonly ShelfFile[];
    wirePuts?: readonly WireFile[];
    deletes?: readonly string[];
  }): Promise<ShelfWriteResult> {
    const cached = this.idempotency.get(`commit:${projectId}:${requestId}`);
    if (cached) return cached;
    const revisions = this.projects.get(projectId);
    if (!revisions) throw new ShelfError(404, 'not_found', 'Shelf project not found');
    const head = String(revisions.length);
    if (baseRevision !== head) {
      throw new ShelfError(409, 'revision_conflict', 'Revision conflict', { headRevision: head });
    }
    const nextFiles = new Map(revisions[revisions.length - 1]!.files);
    for (const del of deletes) nextFiles.delete(del);
    for (const put of puts) nextFiles.set(put.path, this.storeFile(put));
    for (const put of wirePuts) nextFiles.set(put.path, this.storeFile(put));
    revisions.push({ files: nextFiles });
    const receipt = { projectId, revision: String(revisions.length) };
    this.idempotency.set(`commit:${projectId}:${requestId}`, receipt);
    return receipt;
  }

  private resolveRevision(projectId: string, revision?: string): { rev: StoredRevision; revision: string } {
    const revisions = this.projects.get(projectId);
    if (!revisions || !revisions.length) throw new ShelfError(404, 'not_found', 'Shelf project not found');
    if (!revision || revision === 'head') {
      return { rev: revisions[revisions.length - 1]!, revision: String(revisions.length) };
    }
    const index = Number(revision) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= revisions.length) {
      throw new ShelfError(404, 'not_found', 'Shelf revision not found');
    }
    return { rev: revisions[index]!, revision };
  }

  async listFiles(input: { projectId: string; revision?: string; prefix?: string; recursive?: boolean; cursor?: string; limit?: number }):
    Promise<{ files: ManifestFileEntry[]; revision: string; nextCursor?: string }> {
    const { rev, revision } = this.resolveRevision(input.projectId, input.revision);
    let files = [...rev.files.values()].sort((a, b) => a.path.localeCompare(b.path));
    if (input.prefix) files = files.filter(file => file.path.startsWith(input.prefix!));
    return { files, revision };
  }

  async statFile(input: { projectId: string; revision?: string; path: string }): Promise<ManifestFileEntry | null> {
    try {
      const { rev } = this.resolveRevision(input.projectId, input.revision);
      return rev.files.get(input.path) ?? null;
    } catch (error) {
      if (error instanceof ShelfError && error.status === 404) return null;
      throw error;
    }
  }

  async readFileStream(input: { projectId: string; revision?: string; path: string; range?: string; ifNoneMatch?: string; signal?: AbortSignal }):
    Promise<ShelfReadResult> {
    const { rev, revision } = this.resolveRevision(input.projectId, input.revision);
    const meta = rev.files.get(input.path);
    if (!meta) throw new ShelfError(404, 'not_found', 'File not found');
    const blob = this.blobs.get(meta.blobSha256);
    if (!blob) throw new ShelfError(404, 'not_found', 'Blob not found');
    const etag = `"sha256:${meta.blobSha256}"`;
    if (input.ifNoneMatch && input.ifNoneMatch === etag) {
      return { status: 'not_modified', etag, revision };
    }
    let slice = blob.bytes;
    if (input.range) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(input.range);
      if (m) {
        const start = m[1] ? Number(m[1]) : Math.max(0, slice.byteLength - Number(m[2]));
        const end = m[1] && m[2] ? Math.min(slice.byteLength - 1, Number(m[2])) : slice.byteLength - 1;
        slice = slice.subarray(start, end + 1);
      }
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(slice);
        controller.close();
      },
    });
    return {
      status: 'ok',
      stream,
      revision,
      etag,
      ...(meta.contentType && { contentType: meta.contentType }),
      sizeBytes: slice.byteLength,
    };
  }

  async readFileBytes(input: { projectId: string; revision?: string; path: string; signal?: AbortSignal }): Promise<Uint8Array<ArrayBuffer>> {
    const result = await this.readFileStream(input);
    if (result.status !== 'ok') throw new ShelfError(502, 'invalid_response', 'Expected file data');
    return new Uint8Array(await new Response(result.stream).arrayBuffer());
  }
}

export type OpenDesignShelf = Pick<
  ShelfClient,
  'headBlob' | 'uploadBlob' | 'createProject' | 'commitEntry' | 'commit' | 'listFiles' | 'statFile' | 'readFileStream' | 'readFileBytes'
>;
