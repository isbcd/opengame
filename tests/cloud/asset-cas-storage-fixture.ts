import { Readable } from 'node:stream';
import type { StoragePort } from '../../src/contracts/storage.ts';

export class MemoryStorage implements StoragePort {
  readonly objects = new Map<string, { bytes: Buffer; contentType: string }>();
  readonly presignedPuts: Array<{ key: string; contentType: string; contentLength?: number }> = [];
  readonly presignedGets: Array<{ key: string; disposition?: string; cacheWindowSec?: number }> = [];

  async putObject(
    key: string,
    body: Buffer | Uint8Array | Readable | string,
    contentType: string,
  ): Promise<void> {
    if (Buffer.isBuffer(body)) {
      this.objects.set(key, { bytes: Buffer.from(body), contentType });
    } else if (body instanceof Uint8Array) {
      this.objects.set(key, { bytes: Buffer.from(body), contentType });
    } else if (typeof body === 'string') {
      this.objects.set(key, { bytes: Buffer.from(body, 'utf8'), contentType });
    } else {
      const chunks: Buffer[] = [];
      for await (const chunk of body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
      this.objects.set(key, { bytes: Buffer.concat(chunks), contentType });
    }
  }

  async putBlobIfAbsent(key: string, body: Buffer, contentType: string): Promise<{ uploaded: boolean }> {
    if (this.objects.has(key)) return { uploaded: false };
    await this.putObject(key, body, contentType);
    return { uploaded: true };
  }

  async getObjectBuffer(key: string): Promise<Buffer> {
    const entry = this.objects.get(key);
    if (!entry) throw new Error(`NoSuchKey: ${key}`);
    return Buffer.from(entry.bytes);
  }

  async getObjectStream(key: string, range?: string) {
    const entry = this.objects.get(key);
    if (!entry) throw new Error(`NoSuchKey: ${key}`);
    const match = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
    const bytes = match ? entry.bytes.subarray(Number(match[1]), Number(match[2]) + 1) : entry.bytes;
    return {
      stream: Readable.from([Buffer.from(bytes)]),
      contentLength: bytes.byteLength,
      contentType: entry.contentType,
      etag: `"${key}"`,
    };
  }

  async headObject(key: string) {
    const entry = this.objects.get(key);
    if (!entry) return null;
    return {
      contentLength: entry.bytes.byteLength,
      contentType: entry.contentType,
      etag: `"${key}"`,
    };
  }

  async deleteObject(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async deletePrefix(prefix: string): Promise<number> {
    // Same contract as StorageService.deletePrefix: only a scoped folder ending in '/'.
    if (!prefix.endsWith('/')) throw new Error('deletePrefix requires a safe scoped trailing-slash prefix');
    let deleted = 0;
    for (const key of [...this.objects.keys()]) {
      if (key.startsWith(prefix)) {
        this.objects.delete(key);
        deleted += 1;
      }
    }
    return deleted;
  }

  async presignPut(key: string, options: { contentType: string; contentLength?: number }): Promise<string> {
    this.presignedPuts.push({ key, contentType: options.contentType, contentLength: options.contentLength });
    return `https://s3.example.test/openmotion/${encodeURI(key)}?X-Amz-Signature=put-mock`;
  }

  async presignGet(
    key: string,
    options: { responseContentDisposition?: string; responseContentType?: string; cacheWindowSec?: number } = {},
  ): Promise<string> {
    this.presignedGets.push({
      key,
      disposition: options.responseContentDisposition,
      cacheWindowSec: options.cacheWindowSec,
    });
    const disp = options.responseContentDisposition
      ? `&response-content-disposition=${encodeURIComponent(options.responseContentDisposition)}`
      : '';
    const windowPart = options.cacheWindowSec !== undefined ? `&window=${options.cacheWindowSec}` : '';
    return `https://s3.example.test/openmotion/${encodeURI(key)}?X-Amz-Signature=get-mock${disp}${windowPart}`;
  }

  readonly multiparts = new Map<
    string,
    { key: string; contentType: string; parts: Map<number, { etag: string; size: number }> }
  >();
  readonly abortedMultiparts: string[] = [];

  async createMultipartUpload(key: string, contentType: string): Promise<{ uploadId: string }> {
    const uploadId = `mp-${this.multiparts.size + 1}`;
    this.multiparts.set(uploadId, { key, contentType, parts: new Map() });
    return { uploadId };
  }

  async presignUploadPart(key: string, uploadId: string, partNumber: number): Promise<string> {
    return `https://s3.example.test/openmotion/${encodeURI(key)}?uploadId=${uploadId}&partNumber=${partNumber}`;
  }

  async listMultipartParts(_key: string, uploadId: string) {
    const entry = this.multiparts.get(uploadId);
    if (!entry) return [];
    return Array.from(entry.parts.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([partNumber, info]) => ({ partNumber, etag: info.etag, size: info.size }));
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: readonly { partNumber: number; etag: string }[],
  ): Promise<void> {
    const entry = this.multiparts.get(uploadId);
    if (!entry) throw new Error(`Unknown multipart uploadId: ${uploadId}`);
    const payload = Buffer.from(`assembled:${parts.map((p) => `${p.partNumber}=${p.etag}`).join(',')}`);
    this.objects.set(key, { bytes: payload, contentType: entry.contentType });
    this.multiparts.delete(uploadId);
  }

  async abortMultipartUpload(_key: string, uploadId: string): Promise<void> {
    this.abortedMultiparts.push(uploadId);
    this.multiparts.delete(uploadId);
  }

  async ensureBucketAndCors(): Promise<void> {}
}
