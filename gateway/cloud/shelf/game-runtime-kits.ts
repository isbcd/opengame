import { createHash } from 'node:crypto';
import type { GameRuntimeKitId } from '../../../shared/game-runtime-kit.ts';
import { verifyShelfRevision, type ShelfClient } from './client.ts';

export type RuntimeKitFilePayload = {
  path: string;
  body: string | Buffer;
};

export type ShelfRuntimeKitInstallResult = {
  files: string[];
  installed: string[];
  skipped: string[];
  revision: string;
};

/**
 * Writes built-in game runtime kit files directly into a Shelf-backed game project at the pinned revision.
 * Already-present byte-identical files are skipped idempotently; locally modified files at the same path
 * fail with 409 instead of silently overwriting author edits.
 */
export async function importShelfGameRuntimeKits(
  shelf: ShelfClient,
  projectId: string,
  kitIds: readonly GameRuntimeKitId[],
  kitFiles: readonly RuntimeKitFilePayload[],
  pinnedRevision?: string,
): Promise<ShelfRuntimeKitInstallResult> {
  const baseRevision = pinnedRevision ?? (await shelf.getRevision({ projectId })).revision;
  const puts: Array<{ path: string; body: Buffer }> = [];
  const skipped: string[] = [];

  for (const item of kitFiles) {
    const body = Buffer.isBuffer(item.body) ? item.body : Buffer.from(item.body, 'utf8');
    try {
      const existing = await shelf.read({
        projectId,
        path: item.path,
        revision: baseRevision,
        range: `bytes=0-${Math.max(body.length, 1)}`,
      });
      verifyShelfRevision(baseRevision, existing.revision ?? '');
      if (existing.status !== 'ok' || !body.equals(existing.body)) {
        throw Object.assign(
          new Error(`An existing file at ${item.path} differs from the requested runtime kit.`),
          { status: 409, code: 'RUNTIME_KIT_CONFLICT' },
        );
      }
      skipped.push(item.path);
    } catch (error) {
      if ((error as { code?: string }).code !== 'not_found') throw error;
      puts.push({ path: item.path, body });
    }
  }

  let revision = baseRevision;
  if (puts.length > 0) {
    const requestId = 'og-kit:' + createHash('sha256')
      .update(JSON.stringify([projectId, baseRevision, kitIds, puts.map(put => put.path)]))
      .digest('hex');
    revision = (await shelf.commit({ projectId, requestId, baseRevision, puts })).revision;
  }

  return {
    files: kitFiles.map(item => item.path),
    installed: puts.map(put => put.path),
    skipped,
    revision,
  };
}
