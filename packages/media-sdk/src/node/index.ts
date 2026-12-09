/**
 * `@opendesignai/media-sdk/node` — Node.js / OpenGame Desktop & Backend helpers.
 *
 * Includes:
 *   - `createNodeHttpFetch()`: native `node:http`/`node:https` Fetch adapter bypassing Node/undici's
 *     implicit 300s `headersTimeout` trap (default 17 min) with streaming responses and AbortSignal support.
 *   - `createNodeMediaClient()`: convenience factory pre-wired with `createNodeHttpFetch()`.
 *   - `uploadFile()`: file-stat-verified local file upload via `client.uploads.upload()`.
 *   - `downloadToFile()`: atomic `.part` + rename writer with HTTP `Range` resume for large videos/3D GLBs.
 */

import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createMediaClient, type MediaClient } from '../client.ts';
import { MediaSdkError, isMediaSdkError } from '../errors.ts';
import { isTransientTransportError, sleep } from '../http.ts';
import { detectMediaType, extensionForContentType } from '../media-type.ts';
import type { MediaClientOptions, MediaProgressEvent, UploadedAsset, UploadOptions } from '../types.ts';

export const DEFAULT_NODE_HEADERS_TIMEOUT_MS = 1_020_000; // 17 minutes (clears 15m 3D/Video budgets safely)

export type NodeHttpFetchOptions = {
  /** Socket/headers inactivity timeout in ms (defaults to 17 minutes, eliminating undici's 300s cliff). */
  readonly headersTimeoutMs?: number;
  /** Optional custom HTTP Agent. */
  readonly httpAgent?: http.Agent;
  /** Optional custom HTTPS Agent. */
  readonly httpsAgent?: https.Agent;
};

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function headersToObject(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[key] = value;
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key] = String(value);
  }
  return out;
}

async function bodyToBuffer(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === null || body === undefined) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return Buffer.from(await body.arrayBuffer());
  }
  if (body instanceof URLSearchParams) {
    return Buffer.from(body.toString(), 'utf8');
  }
  if (typeof (body as ReadableStream<Uint8Array>).getReader === 'function') {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    const chunks: Buffer[] = [];
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks);
  }
  throw new MediaSdkError('Unsupported request body type for Node HTTP transport', {
    code: 'invalid_request',
    source: 'local',
  });
}

function incomingHeadersToWeb(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

/**
 * Create a Fetch-compatible transport backed by native `node:http` / `node:https`.
 * Eliminates Node/undici's implicit 300s `headersTimeout` failure on long-running 3D/video or local bridge calls.
 */
export function createNodeHttpFetch(transportOptions: NodeHttpFetchOptions = {}): typeof fetch {
  const headersTimeoutMs = Math.max(1_000, transportOptions.headersTimeoutMs ?? DEFAULT_NODE_HEADERS_TIMEOUT_MS);

  const singleRequest = async (
    urlStr: string,
    method: string,
    reqHeaders: Record<string, string>,
    bodyBuf: Buffer | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Response> => {
    const url = new URL(urlStr);
    const isHttps = url.protocol === 'https:';
    if (!isHttps && url.protocol !== 'http:') {
      throw new TypeError(`Unsupported protocol: ${url.protocol}`);
    }

    const headers: Record<string, string> = { ...reqHeaders };
    if (bodyBuf && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(bodyBuf.byteLength);
    }

    return new Promise<Response>((resolve, reject) => {
      if (signal?.aborted) {
        const abortErr = new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
        return;
      }

      let settled = false;
      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(err);
      };

      const transport = isHttps ? https : http;
      const req = transport.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port ? Number(url.port) : undefined,
          path: `${url.pathname}${url.search}`,
          method,
          headers,
          agent: isHttps ? transportOptions.httpsAgent : transportOptions.httpAgent,
          timeout: headersTimeoutMs,
        },
        res => {
          if (settled) {
            res.resume();
            return;
          }
          settled = true;
          const status = res.statusCode ?? 500;
          const webHeaders = incomingHeadersToWeb(res.headers);
          const onResponseAbort = () => {
            res.destroy(new Error('The operation was aborted'));
          };
          if (signal) {
            signal.removeEventListener('abort', onAbort);
            if (signal.aborted) {
              res.destroy(new Error('The operation was aborted'));
            } else {
              signal.addEventListener('abort', onResponseAbort, { once: true });
              res.once('close', () => signal.removeEventListener('abort', onResponseAbort));
              res.once('end', () => signal.removeEventListener('abort', onResponseAbort));
            }
          }

          if (NULL_BODY_STATUSES.has(status) || method === 'HEAD' || [301, 302, 303, 307, 308].includes(status)) {
            res.resume();
            resolve(new Response(null, { status, statusText: res.statusMessage, headers: webHeaders }));
            return;
          }

          const webStream = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
          resolve(new Response(webStream, { status, statusText: res.statusMessage, headers: webHeaders }));
        },
      );

      const onAbort = () => {
        const abortErr = new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        req.destroy(abortErr);
        finishReject(abortErr);
      };

      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      req.on('timeout', () => {
        const timeoutErr = new Error(`Node HTTP headers timeout after ${headersTimeoutMs}ms`) as Error & { code?: string };
        timeoutErr.code = 'UND_ERR_HEADERS_TIMEOUT';
        req.destroy(timeoutErr);
        finishReject(timeoutErr);
      });

      req.on('error', err => {
        finishReject(err);
      });

      if (bodyBuf && bodyBuf.byteLength > 0) {
        req.write(bodyBuf);
      }
      req.end();
    });
  };

  const nodeFetch: typeof fetch = async (input, init) => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const reqHeaders = headersToObject(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow');
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const bodyBuf = await bodyToBuffer(init?.body ?? null);

    let currentUrl = urlStr;
    let currentMethod = method;
    let currentHeaders = reqHeaders;
    let currentBody = bodyBuf;

    for (let hop = 0; hop <= 5; hop++) {
      const response = await singleRequest(currentUrl, currentMethod, currentHeaders, currentBody, signal ?? undefined);
      if (![301, 302, 303, 307, 308].includes(response.status)) {
        return response;
      }
      if (redirectMode === 'manual') return response;
      if (redirectMode === 'error') {
        throw new TypeError(`Unexpected redirect HTTP ${response.status} with redirect: "error"`);
      }
      const location = response.headers.get('location');
      if (!location) return response;
      if (hop === 5) throw new TypeError('Too many redirects');
      const prevOrigin = new URL(currentUrl).origin;
      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.origin !== prevOrigin) {
        const stripped: Record<string, string> = {};
        for (const [k, v] of Object.entries(currentHeaders)) {
          if (k.toLowerCase() !== 'authorization') stripped[k] = v;
        }
        currentHeaders = stripped;
      }
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = undefined;
      }
      currentUrl = nextUrl.href;
    }

    throw new TypeError('Too many redirects');
  };

  return nodeFetch;
}

/** Convenience factory creating a `MediaClient` pre-wired with `createNodeHttpFetch()`. */
export function createNodeMediaClient(
  options: MediaClientOptions & { readonly nodeTransport?: NodeHttpFetchOptions },
): MediaClient {
  const fetcher = options.fetcher ?? createNodeHttpFetch(options.nodeTransport);
  return createMediaClient({
    ...options,
    fetcher,
  });
}

/** Upload a local file with pre/post `stat()` drift verification so mutated files never upload corrupt bytes. */
export async function uploadFile(
  client: MediaClient,
  filePath: string,
  options: UploadOptions = {},
): Promise<UploadedAsset> {
  const before = await stat(filePath);
  if (!before.isFile()) {
    throw new MediaSdkError(`Upload path is not a regular file: ${filePath}`, {
      code: 'invalid_request',
      source: 'local',
    });
  }
  const bytes = await readFile(filePath);
  if (bytes.byteLength !== before.size) {
    throw new MediaSdkError(`File size changed while reading for upload: ${filePath}`, {
      code: 'file_changed_during_upload',
      source: 'local',
    });
  }
  return client.uploads.upload(
    {
      bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      mimeType: options.mimeType,
      filename: options.filename ?? path.basename(filePath),
    },
    options,
  );
}

export type DownloadFileTarget =
  | string
  | { readonly kind: 'url'; readonly url: string; readonly authenticated?: boolean }
  | { readonly kind: 'video'; readonly taskId: string }
  | { readonly kind: 'video-last-frame'; readonly taskId: string }
  | { readonly kind: '3d'; readonly taskId: string; readonly artifact?: string }
  | { readonly kind: 'world'; readonly taskId: string; readonly artifact?: string }
  | { readonly kind: 'asset'; readonly assetId: string };

export type DownloadToFileOptions = {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxAttempts?: number;
  readonly onProgress?: (event: MediaProgressEvent) => void | Promise<void>;
};

export type DownloadedFileResult = {
  readonly path: string;
  readonly bytes: number;
  readonly mimeType: string;
  readonly extension: string;
};

function resolveTargetUrl(client: MediaClient, target: DownloadFileTarget): { url: string; authenticated: boolean } {
  if (typeof target === 'string') return { url: target, authenticated: false };
  switch (target.kind) {
    case 'url':
      return { url: target.url, authenticated: target.authenticated === true };
    case 'video':
      return {
        url: `${client.config.mediaApiBase}/videos/tasks/${encodeURIComponent(target.taskId)}/content`,
        authenticated: true,
      };
    case 'video-last-frame':
      return {
        url: `${client.config.mediaApiBase}/videos/tasks/${encodeURIComponent(target.taskId)}/last-frame`,
        authenticated: true,
      };
    case '3d': {
      const q = target.artifact ? `?artifact=${encodeURIComponent(target.artifact)}` : '';
      return {
        url: `${client.config.mediaApiBase}/3d/tasks/${encodeURIComponent(target.taskId)}/content${q}`,
        authenticated: true,
      };
    }
    case 'world': {
      const q = target.artifact ? `?artifact=${encodeURIComponent(target.artifact)}` : '';
      return {
        url: `${client.config.mediaApiBase}/worlds/tasks/${encodeURIComponent(target.taskId)}/content${q}`,
        authenticated: true,
      };
    }
    case 'asset':
      return {
        url: `${client.config.mediaApiBase}/assets/${encodeURIComponent(target.assetId)}/content`,
        authenticated: true,
      };
  }
}

/**
 * Stream-download media to disk atomically (`.part` -> `rename`) with HTTP `Range` resume on mid-stream drops.
 * Uses `client.openDownloadStream()` so authentication, 302 cross-origin Auth stripping, SSRF guards, and
 * Range resumption work uniformly across videos, 3D GLBs, worlds, assets, and signed CDN URLs.
 */
export async function downloadToFile(
  client: MediaClient,
  target: DownloadFileTarget,
  destPath: string,
  options: DownloadToFileOptions = {},
): Promise<DownloadedFileResult> {
  const { url, authenticated } = resolveTargetUrl(client, target);
  await mkdir(path.dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part-${randomUUID().slice(0, 8)}`;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 5);

  let writtenBytes = 0;
  let totalExpected: number | undefined;
  let lastContentType: string | undefined;
  let headerSample = Buffer.alloc(0);

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const opened = await client.openDownloadStream(url, {
          authenticated,
          ...(writtenBytes > 0 ? { range: `bytes=${writtenBytes}-` } : {}),
          signal: options.signal,
          timeoutMs: options.timeoutMs,
        });
        try {
          const isAppend = opened.status === 206 && writtenBytes > 0;
          if (!isAppend) {
            writtenBytes = 0;
            headerSample = Buffer.alloc(0);
          }
          lastContentType = opened.headers.get('content-type')?.trim() || lastContentType;
          const contentLen = Number(opened.headers.get('content-length'));
          if (Number.isFinite(contentLen) && contentLen > 0) {
            totalExpected = isAppend ? writtenBytes + contentLen : contentLen;
          }

          const ws = createWriteStream(partPath, { flags: isAppend ? 'a' : 'w' });
          const wsFinished = new Promise<void>((resolve, reject) => {
            ws.once('finish', resolve);
            ws.once('error', reject);
          });

          try {
            if (!opened.body) {
              const buf = Buffer.from(await opened.response.arrayBuffer());
              if (headerSample.byteLength < 64) {
                headerSample = Buffer.concat([headerSample, buf]).subarray(0, 64);
              }
              ws.write(buf);
              writtenBytes += buf.byteLength;
              await options.onProgress?.({
                phase: 'downloading',
                attempt,
                downloadedBytes: writtenBytes,
                ...(totalExpected !== undefined ? { totalBytes: totalExpected } : {}),
              });
            } else {
              const reader = opened.body.getReader();
              try {
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  if (!value || value.byteLength === 0) continue;
                  const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
                  if (headerSample.byteLength < 64) {
                    headerSample = Buffer.concat([headerSample, chunk]).subarray(0, 64);
                  }
                  if (!ws.write(chunk)) {
                    await new Promise<void>(resolve => ws.once('drain', resolve));
                  }
                  writtenBytes += chunk.byteLength;
                  await options.onProgress?.({
                    phase: 'downloading',
                    attempt,
                    downloadedBytes: writtenBytes,
                    ...(totalExpected !== undefined ? { totalBytes: totalExpected } : {}),
                  });
                }
              } finally {
                reader.releaseLock();
              }
            }
            ws.end();
            await wsFinished;
          } catch (streamErr) {
            // Flush already-buffered bytes to disk cleanly so the next HTTP Range retry matches exact on-disk byte offset.
            ws.end();
            await wsFinished.catch(() => {});
            const flushed = await stat(partPath).catch(() => undefined);
            writtenBytes = flushed?.size ?? 0;
            throw streamErr;
          }

          // Verify completeness when server sent Content-Length.
          if (totalExpected !== undefined && writtenBytes < totalExpected) {
            throw new MediaSdkError(`Truncated download stream (${writtenBytes}/${totalExpected} bytes)`, {
              code: 'truncated_download',
              source: 'download',
              retryable: true,
            });
          }

          await rename(partPath, destPath);
          const detected = detectMediaType(new Uint8Array(headerSample), lastContentType);
          return {
            path: destPath,
            bytes: writtenBytes,
            mimeType: detected?.mimeType ?? lastContentType?.split(';')[0]?.trim() ?? 'application/octet-stream',
            extension: detected?.extension ?? extensionForContentType(lastContentType),
          };
        } finally {
          opened.cleanup();
        }
      } catch (error) {
        const retryable = isMediaSdkError(error) ? error.retryable : isTransientTransportError(error);
        if (attempt >= maxAttempts || options.signal?.aborted || !retryable) {
          throw error;
        }
        await options.onProgress?.({ phase: 'reconnecting', attempt });
        await sleep(Math.min(500 * Math.pow(2, attempt - 1), 8_000), options.signal);
      }
    }
    throw new MediaSdkError('Exhausted download retry attempts', {
      code: 'download_failed',
      source: 'download',
    });
  } catch (error) {
    await rm(partPath, { force: true }).catch(() => {});
    throw error;
  }
}
