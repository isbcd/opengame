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
import { Readable, type Writable } from 'node:stream';
import { createMediaClient, type MediaClient } from '../client.ts';
import { MediaSdkError, isMediaSdkError } from '../errors.ts';
import { isTransientTransportError, sleep } from '../http.ts';
import { detectMediaType, extensionForContentType } from '../media-type.ts';
import type { AuthProvider, MediaClientOptions, MediaProgressEvent, UploadedAsset, UploadOptions } from '../types.ts';

export const DEFAULT_NODE_HEADERS_TIMEOUT_MS = 1_020_000; // 17 minutes (clears 15m 3D/Video budgets safely)

export type NodeHttpFetchOptions = {
  /** Response headers wait timeout in ms (cleared as soon as response headers arrive so slow body streams are never killed; defaults to 17 minutes, eliminating undici's 300s cliff). */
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

type NodeRequestBody =
  | { readonly kind: 'buffer'; readonly data: Buffer }
  | { readonly kind: 'stream'; readonly stream: ReadableStream<Uint8Array> };

function isReadableStreamBody(body: BodyInit | null | undefined): body is ReadableStream<Uint8Array> {
  return (
    Boolean(body)
    && typeof body === 'object'
    && typeof (body as ReadableStream<Uint8Array>).getReader === 'function'
  );
}

function hasExplicitContentLength(headers: Record<string, string>): boolean {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'content-length') {
      const trimmed = value.trim();
      return /^\d+$/.test(trimmed);
    }
  }
  return false;
}

function waitForRequestDrain(
  req: http.ClientRequest,
  signal: AbortSignal | undefined,
  registerStop: (fn: () => void) => () => void,
): Promise<void> {
  if (req.destroyed || req.writableEnded) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let finished = false;
    const unregisterStop = registerStop(() => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve();
    });
    const cleanup = () => {
      req.off('drain', onDrain);
      req.off('error', onError);
      req.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
      unregisterStop();
    };
    const onDrain = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(err);
    };
    const onClose = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve();
    };
    const onAbort = () => {
      if (finished) return;
      finished = true;
      cleanup();
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };
    req.once('drain', onDrain);
    req.once('error', onError);
    req.once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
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
  if (isReadableStreamBody(body)) {
    const reader = body.getReader();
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
 * Eliminates Node/undici's implicit 300s `headersTimeout` failure on long-running 3D/video or local bridge calls,
 * and streams `ReadableStream` bodies with explicit `Content-Length` directly to `req.write()` honoring `drain` backpressure.
 */
export function createNodeHttpFetch(transportOptions: NodeHttpFetchOptions = {}): typeof fetch {
  const rawHeadersTimeout = transportOptions.headersTimeoutMs;
  const headersTimeoutMs =
    typeof rawHeadersTimeout === 'number' && Number.isFinite(rawHeadersTimeout)
      ? Math.max(1_000, rawHeadersTimeout)
      : DEFAULT_NODE_HEADERS_TIMEOUT_MS;

  const singleRequest = async (
    urlStr: string,
    method: string,
    reqHeaders: Record<string, string>,
    body: NodeRequestBody | undefined,
    redirectMode: RequestRedirect,
    signal: AbortSignal | undefined,
  ): Promise<Response> => {
    const url = new URL(urlStr);
    const isHttps = url.protocol === 'https:';
    if (!isHttps && url.protocol !== 'http:') {
      throw new TypeError(`Unsupported protocol: ${url.protocol}`);
    }

    const headers: Record<string, string> = { ...reqHeaders };
    if (body?.kind === 'buffer' && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(body.data.byteLength);
    }

    return new Promise<Response>((resolve, reject) => {
      if (signal?.aborted) {
        const abortErr = new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
        return;
      }

      let settled = false;
      let headersTimer: ReturnType<typeof setTimeout> | undefined;
      const stopCallbacks = new Set<() => void>();
      const registerStop = (fn: () => void) => {
        stopCallbacks.add(fn);
        return () => {
          stopCallbacks.delete(fn);
        };
      };
      const triggerStop = () => {
        for (const fn of stopCallbacks) {
          try {
            fn();
          } catch {
            // ignore cleanup errors
          }
        }
        stopCallbacks.clear();
      };

      const clearHeadersTimer = () => {
        if (headersTimer !== undefined) {
          clearTimeout(headersTimer);
          headersTimer = undefined;
        }
      };

      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        clearHeadersTimer();
        if (signal) signal.removeEventListener('abort', onAbort);
        triggerStop();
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
        },
        res => {
          clearHeadersTimer();
          req.setTimeout(0);
          if (settled) {
            res.on('error', () => {});
            res.resume();
            return;
          }
          if (signal?.aborted) {
            res.on('error', () => {});
            res.destroy();
            const abortErr = new Error('The operation was aborted');
            abortErr.name = 'AbortError';
            finishReject(abortErr);
            return;
          }
          settled = true;
          if (signal) signal.removeEventListener('abort', onAbort);
          triggerStop();

          const status = res.statusCode ?? 500;
          const webHeaders = incomingHeadersToWeb(res.headers);
          const shouldDrainRedirect =
            [301, 302, 303, 307, 308].includes(status)
            && (redirectMode === 'error' || (redirectMode === 'follow' && webHeaders.has('location')));

          if (NULL_BODY_STATUSES.has(status) || method === 'HEAD' || shouldDrainRedirect) {
            res.on('error', () => {});
            res.resume();
            resolve(new Response(null, { status, statusText: res.statusMessage, headers: webHeaders }));
            return;
          }

          const webStream = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
          if (signal) {
            const onResponseAbort = () => {
              const abortErr = new Error('The operation was aborted');
              abortErr.name = 'AbortError';
              res.destroy(abortErr);
            };
            const cleanupResponseAbort = () => {
              signal.removeEventListener('abort', onResponseAbort);
            };
            signal.addEventListener('abort', onResponseAbort, { once: true });
            res.once('close', cleanupResponseAbort);
            res.once('end', cleanupResponseAbort);
          }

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

      req.once('close', clearHeadersTimer);

      req.on('error', err => {
        finishReject(err);
      });

      headersTimer = setTimeout(() => {
        const timeoutErr = new Error(`Node HTTP headers timeout after ${headersTimeoutMs}ms`) as Error & { code?: string };
        timeoutErr.code = 'UND_ERR_HEADERS_TIMEOUT';
        req.destroy(timeoutErr);
        finishReject(timeoutErr);
      }, headersTimeoutMs);

      if (body?.kind === 'stream') {
        const reader = body.stream.getReader();
        const unregisterReaderStop = registerStop(() => {
          void reader.cancel().catch(() => {});
        });
        void (async () => {
          try {
            for (;;) {
              if (settled || signal?.aborted || req.destroyed) {
                await reader.cancel().catch(() => {});
                return;
              }
              const { done, value } = await reader.read();
              if (done) break;
              if (!value || value.byteLength === 0) continue;
              if (settled || signal?.aborted || req.destroyed) {
                await reader.cancel().catch(() => {});
                return;
              }
              const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
              if (!req.write(chunk)) {
                await waitForRequestDrain(req, signal, registerStop);
              }
            }
            if (!settled && !req.destroyed && !req.writableEnded) {
              req.end();
            }
          } catch (streamErr) {
            await reader.cancel().catch(() => {});
            if (!settled) {
              const err = streamErr instanceof Error ? streamErr : new Error(String(streamErr));
              req.destroy(err);
              finishReject(err);
            }
          } finally {
            unregisterReaderStop();
            try {
              reader.releaseLock();
            } catch {
              // ignore if already released
            }
          }
        })();
      } else {
        if (body?.kind === 'buffer' && body.data.byteLength > 0) {
          req.write(body.data);
        }
        req.end();
      }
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
    const rawBody =
      init?.body !== undefined
        ? init.body
        : input instanceof Request && method !== 'GET' && method !== 'HEAD'
          ? input.body
          : null;

    let currentBody: NodeRequestBody | undefined;
    if (isReadableStreamBody(rawBody) && hasExplicitContentLength(reqHeaders)) {
      currentBody = { kind: 'stream', stream: rawBody };
    } else {
      const bodyBuf = await bodyToBuffer(rawBody);
      currentBody = bodyBuf ? { kind: 'buffer', data: bodyBuf } : undefined;
    }

    let currentUrl = urlStr;
    let currentMethod = method;
    let currentHeaders = reqHeaders;

    for (let hop = 0; hop <= 5; hop++) {
      const response = await singleRequest(
        currentUrl,
        currentMethod,
        currentHeaders,
        currentBody,
        redirectMode,
        signal ?? undefined,
      );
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
          const lower = k.toLowerCase();
          if (
            lower === 'authorization'
            || lower === 'proxy-authorization'
            || lower === 'cookie'
            || lower === 'x-internal-token'
            || lower === 'x-vela-workspace-id'
            || lower.startsWith('x-workspace-')
            || lower.startsWith('x-opendesign-')
          ) {
            continue;
          }
          stripped[k] = v;
        }
        currentHeaders = stripped;
      }
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = undefined;
      } else if (currentBody?.kind === 'stream') {
        throw new TypeError('Cannot follow redirect after streaming request body');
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
  /**
   * Explicitly enable or disable API authentication for string or `{ kind: 'url' }` targets.
   * When omitted on a string URL (or `{ kind: 'url' }` with `target.authenticated === undefined`),
   * URLs matching the exact `client.config.mediaApiBase` origin + path prefix auto-authenticate,
   * while third-party/CDN origins never receive credentials.
   */
  readonly authenticated?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly deadlineAt?: number;
  readonly auth?: AuthProvider;
  readonly workspaceId?: string;
  readonly scopeKey?: string;
  readonly maxAttempts?: number;
  readonly onProgress?: (event: MediaProgressEvent) => void | Promise<void>;
};

export type DownloadedFileResult = {
  readonly path: string;
  readonly bytes: number;
  readonly mimeType: string;
  readonly extension: string;
};

function isSameOriginMediaApiUrl(client: MediaClient, rawUrl: string): boolean {
  let targetUrl: URL;
  let apiBaseUrl: URL;
  try {
    targetUrl = new URL(rawUrl);
    apiBaseUrl = new URL(client.config.mediaApiBase);
  } catch {
    return false;
  }
  if (targetUrl.username || targetUrl.password) return false;
  if (targetUrl.origin !== apiBaseUrl.origin) return false;
  const apiBasePath = apiBaseUrl.pathname.replace(/\/+$/u, '');
  return targetUrl.pathname.startsWith(`${apiBasePath}/`);
}

function resolveTargetUrl(
  client: MediaClient,
  target: DownloadFileTarget,
  options: DownloadToFileOptions = {},
): { url: string; authenticated: boolean } {
  if (typeof target === 'string') {
    const authenticated = options.authenticated ?? isSameOriginMediaApiUrl(client, target);
    return { url: target, authenticated };
  }
  switch (target.kind) {
    case 'url': {
      const authenticated =
        target.authenticated ?? options.authenticated ?? isSameOriginMediaApiUrl(client, target.url);
      return { url: target.url, authenticated };
    }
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
 * Wait for a Node `Writable` stream to emit `'drain'`, rejecting immediately on stream `'error'`,
 * premature `'close'`, or `AbortSignal` abort, and always removing all attached listeners.
 */
export function waitForWritableDrain(ws: Writable, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      new MediaSdkError('Download aborted while waiting for file write drain', {
        code: 'aborted',
        source: 'local',
        retryable: false,
        cause: signal.reason,
      }),
    );
  }
  if (ws.errored) {
    return Promise.reject(ws.errored);
  }
  if (ws.destroyed || ws.closed || ws.writableEnded || ws.writableFinished) {
    return Promise.reject(
      new MediaSdkError('Writable stream closed before draining', {
        code: 'download_write_closed',
        source: 'local',
        retryable: false,
      }),
    );
  }

  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      ws.off('drain', onDrain);
      ws.off('error', onError);
      ws.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(
        ws.errored ?? new MediaSdkError('Writable stream closed before draining', {
          code: 'download_write_closed',
          source: 'local',
          retryable: false,
        }),
      );
    };
    const onAbort = () => {
      cleanup();
      reject(
        new MediaSdkError('Download aborted while waiting for file write drain', {
          code: 'aborted',
          source: 'local',
          retryable: false,
          cause: signal?.reason,
        }),
      );
    };

    ws.on('drain', onDrain);
    ws.on('error', onError);
    ws.on('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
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
  const { url, authenticated } = resolveTargetUrl(client, target, options);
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
          deadlineAt: options.deadlineAt,
          auth: options.auth,
          workspaceId: options.workspaceId,
          scopeKey: options.scopeKey,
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
            const cleanup = () => {
              ws.off('finish', onFinish);
              ws.off('error', onError);
              ws.off('close', onClose);
            };
            const onFinish = () => {
              cleanup();
              resolve();
            };
            const onError = (err: Error) => {
              cleanup();
              reject(err);
            };
            const onClose = () => {
              cleanup();
              if (ws.writableFinished) {
                resolve();
              } else {
                reject(
                  ws.errored ?? new MediaSdkError('File write stream closed before finishing', {
                    code: 'download_write_closed',
                    source: 'local',
                    retryable: false,
                  }),
                );
              }
            };
            ws.once('finish', onFinish);
            ws.once('error', onError);
            ws.once('close', onClose);
          });
          // Mark handled so an async write error before `await wsFinished` never triggers UnhandledPromiseRejection.
          wsFinished.catch(() => {});

          try {
            if (!opened.body) {
              const buf = Buffer.from(await opened.response.arrayBuffer());
              if (headerSample.byteLength < 64) {
                headerSample = Buffer.concat([headerSample, buf]).subarray(0, 64);
              }
              if (!ws.write(buf)) {
                await waitForWritableDrain(ws, options.signal);
              }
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
                    await waitForWritableDrain(ws, options.signal);
                  }
                  writtenBytes += chunk.byteLength;
                  await options.onProgress?.({
                    phase: 'downloading',
                    attempt,
                    downloadedBytes: writtenBytes,
                    ...(totalExpected !== undefined ? { totalBytes: totalExpected } : {}),
                  });
                }
              } catch (readOrWriteErr) {
                await reader.cancel().catch(() => {});
                throw readOrWriteErr;
              } finally {
                reader.releaseLock();
              }
            }
            ws.end();
            await wsFinished;
          } catch (streamErr) {
            // Abort immediately destroys the stream; otherwise flush buffered bytes cleanly so Range retry matches exact on-disk offset.
            if (options.signal?.aborted) {
              ws.destroy();
            } else if (!ws.destroyed && !ws.writableEnded) {
              ws.end();
            }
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

/**
 * Bridge any Web Fetch `(request: Request) => Promise<Response>` handler (such as
 * `createMediaServerHandler` from `@opendesignai/media-sdk/server`) onto a standard Node.js
 * `http.createServer` / Express / Fastify `(req, res)` listener with streaming request & response
 * bodies and clean client-abort propagation.
 */
export function toNodeMediaHandler(
  handler: (request: Request) => Promise<Response>,
): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void> {
  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.once('close', onClose);
    try {
      const host = req.headers.host || '127.0.0.1';
      const proto =
        typeof req.headers['x-forwarded-proto'] === 'string' && req.headers['x-forwarded-proto']
          ? req.headers['x-forwarded-proto'].split(',')[0]!.trim()
          : 'http';
      const url = `${proto}://${host}${req.url || '/'}`;
      const method = (req.method || 'GET').toUpperCase();
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item);
        } else {
          headers.set(key, value);
        }
      }
      const hasBody = method !== 'GET' && method !== 'HEAD';
      const init: RequestInit & { duplex?: 'half' } = {
        method,
        headers,
        signal: controller.signal,
        ...(hasBody
          ? {
              body: Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>,
              duplex: 'half' as const,
            }
          : {}),
      };
      const webReq = new Request(url, init);
      const webRes = await handler(webReq);

      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });

      if (!webRes.body || method === 'HEAD') {
        res.end();
        return;
      }

      const reader = webRes.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          if (!res.write(value)) {
            await waitForWritableDrain(res, controller.signal);
          }
        }
        if (!res.writableEnded) res.end();
      } catch (streamErr) {
        await reader.cancel().catch(() => {});
        if (!res.writableEnded) res.destroy(streamErr instanceof Error ? streamErr : undefined);
      } finally {
        reader.releaseLock();
      }
    } catch (err) {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({
            error: {
              code: 'internal_error',
              category: 'infra_error',
              uiAction: 'retry',
              message: err instanceof Error ? err.message : 'Internal server error',
              retryable: true,
            },
          }),
        );
      } else if (!res.writableEnded) {
        res.destroy();
      }
    } finally {
      res.off('close', onClose);
    }
  };
}
