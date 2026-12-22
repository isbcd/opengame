import type { NodeLensClient, NodeSpanHandle } from '@powerformer/lens/node';
import { createMiddleware } from 'hono/factory';
import { isCloudError } from '../contracts/errors.ts';
import type { Logger } from '../infra/logger.ts';
import type { ArchiveImportPhase } from '../services/project-archive-service.ts';

// Error text may include paths, request IDs, titles, or storage keys. Emit only fixed descriptions.
function failureMessage(error: Error | undefined, status: number): string {
  if (status === 413) return 'Archive exceeds the upload limit.';
  if (!isCloudError(error)) return 'Archive import failed.';
  const message = error.message;
  if (error.code === 'INVALID_PATH') {
    return message.startsWith('Duplicate') ? 'Duplicate project path.' : 'Invalid project path.';
  }
  if (message.startsWith('INVALID_PROJECT_ARCHIVE:')) return 'Invalid or unsupported ZIP.';
  if (message.startsWith('PROJECT_ARCHIVE_TOO_LARGE:')) return 'Archive exceeds the size limit.';
  if (message.includes('index.html')) return 'Missing required index.html.';
  if (message.includes('manifest')) return 'Invalid archive manifest.';
  if (message.startsWith('Archive contains more than')) return 'Too many projects.';
  if (message.includes('requestId')) return 'Invalid or conflicting request ID.';
  if (message.startsWith('Multipart upload')) return 'Missing ZIP upload.';
  return 'Archive import failed.';
}

interface ImportProgress {
  phase: (next: ArchiveImportPhase) => void;
  bytes: number;
  files: number;
  expandedBytes: number;
}

export function archiveImportTiming(deps: { lens?: NodeLensClient; logger?: Logger }) {
  return createMiddleware<{ Variables: { archiveProgress?: ImportProgress } }>(async (c, next) => {
    const run = async (span?: NodeSpanHandle) => {
      const started = performance.now();
      let last = started;
      let current: ArchiveImportPhase = 'receive';
      const durations = { receive: 0, hash: 0, lookup: 0, unzip: 0, validate: 0, create: 0, storage: 0 };
      const progress: ImportProgress = {
        bytes: Number(c.req.header('content-length')) || 0, files: 0, expandedBytes: 0,
        phase(nextPhase) {
          const now = performance.now();
          durations[current] += now - last;
          last = now;
          current = nextPhase;
        },
      };
      c.set('archiveProgress', progress);
      await next();
      progress.phase(current);
      const fields = {
        durationMs: last - started, bodyBytes: progress.bytes,
        expandedBytes: progress.expandedBytes, fileCount: progress.files,
        receiveMs: durations.receive, hashMs: durations.hash, lookupMs: durations.lookup,
        unzipMs: durations.unzip, validateMs: durations.validate,
        createMs: durations.create, storageMs: durations.storage,
      };
      span?.setAttributes(fields);
      if (c.res.status >= 400) {
        span?.setStatus(2);
        deps.logger?.warn('Project archive import failed', {
          ...fields, phase: current,
          code: isCloudError(c.error) ? c.error.code : c.res.status === 413 ? 'INVALID_ARGUMENT' : 'INTERNAL_ERROR',
          message: failureMessage(c.error, c.res.status),
        });
      } else {
        deps.logger?.info('Project archive import completed', fields);
      }
    };
    return deps.lens ? deps.lens.startSpan('project-archive.import', run) : run();
  });
}
