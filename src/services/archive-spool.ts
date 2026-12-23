import { Busboy, type BusboyInstance } from '@fastify/busboy';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { runtimeEnv } from '../../shared/runtime-env.ts';
import { PROJECT_ARCHIVE_LIMITS } from '../../shared/project-archive.ts';
import { CloudError } from '../contracts/errors.ts';

export const metadataLimit = 1024 * 1024;

export async function withArchiveDirectory<T>(work: (dir: string) => Promise<T>): Promise<T> {
  // The cloud data volume has more scratch space than the system temporary volume.
  const root = runtimeEnv.get('dataDir') || tmpdir();
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'archive-'));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export type SpoolFile = { path: string; name: string; type: string; byteLength: number; sha256: string };

function tooLarge() {
  return new CloudError('INVALID_ARGUMENT', 'Upload exceeds 500 MB (500000000 bytes)', {
    status: 413, applied: false,
  });
}

function invalidForm() {
  return new CloudError('INVALID_ARGUMENT', 'Invalid multipart form.', { status: 400, applied: false });
}

function requestStream(request: Request) {
  if (!request.body) return Readable.from([]);
  const body = request.body as import('node:stream/web').ReadableStream<Uint8Array>;
  return Readable.fromWeb(body, { signal: request.signal });
}

export async function spoolUpload(request: Request, dir: string, maxBytes: number = PROJECT_ARCHIVE_LIMITS.bytes) {
  if (Number(request.headers.get('content-length')) > maxBytes) throw tooLarge();
  const type = request.headers.get('content-type') ?? '';
  const multipart = /^multipart\/form-data\b/i.test(type);
  const fields = new Map<string, string>();
  const files: SpoolFile[] = [];
  const signal = request.signal;
  const source = requestStream(request);
  let total = 0;
  const counter = new Transform({
    transform(chunk, _, done) {
      total += chunk.length;
      done(total > maxBytes ? tooLarge() : null, chunk);
    },
  });
  async function save(input: Readable, name: string, mime: string) {
    const file = { path: join(dir, String(files.length)), name, type: mime, byteLength: 0, sha256: '' };
    files.push(file);
    const hash = createHash('sha256');
    const digest = new Transform({
      transform(chunk, _, done) {
        file.byteLength += chunk.length;
        hash.update(chunk);
        done(null, chunk);
      },
    });
    const destination = createWriteStream(file.path, { flags: 'wx', mode: 0o600 });
    if (multipart) await pipeline(input, digest, destination, { signal });
    else await pipeline(input, counter, digest, destination, { signal });
    file.sha256 = hash.digest('hex');
  }
  if (!multipart) {
    await save(source, '', type);
    return { files, fields, multipart };
  }

  let parser: BusboyInstance;
  try {
    parser = new Busboy({ headers: { 'content-type': type }, limits: { fieldSize: metadataLimit } });
  } catch {
    source.destroy();
    throw invalidForm();
  }
  const writes = new Set<Promise<void>>();
  const active = new Set<Readable>();
  let failure: Error | undefined;
  const fail = (error: Error) => {
    failure ??= error;
    parser.destroy(error);
  };
  parser.on('field', (key, value, _, truncated) => {
    if (truncated) return fail(invalidForm());
    if (['requestId', 'directory', 'path'].includes(key) && !fields.has(key)) fields.set(key, value);
  });
  parser.on('file', (key, stream, name, _, mime) => {
    if (key !== 'file') {
      stream.on('error', fail).resume();
      return;
    }
    active.add(stream);
    const write = save(stream, name ?? '', mime).catch(fail).finally(() => {
      active.delete(stream);
      writes.delete(write);
    });
    writes.add(write);
  });
  try {
    await pipeline(source, counter, parser, { signal });
  } catch (error) {
    for (const stream of active) stream.destroy();
    throw failure ?? (error instanceof CloudError ? error : invalidForm());
  } finally {
    await Promise.all(writes);
  }
  if (failure) throw failure;
  return { files, fields, multipart };
}

export async function readExportMetadata(request: Request) {
  if (!request.body) return {};
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of requestStream(request)) {
    size += chunk.length;
    if (size > metadataLimit) {
      throw new CloudError('INVALID_ARGUMENT', 'Archive request exceeds 1 MiB.', { status: 413, applied: false });
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}
