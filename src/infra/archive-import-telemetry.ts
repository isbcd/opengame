import { createHash } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';

export async function archiveDigest(bytes: Buffer) {
  const hash = createHash('sha256');
  for (let offset = 0; offset < bytes.length; offset += 2_000_000) {
    if (offset) await setImmediate();
    hash.update(bytes.subarray(offset, offset + 2_000_000));
  }
  return hash.digest('hex');
}

export function observeArchiveImport(emit: () => unknown): void {
  try {
    const result = emit();
    if (result instanceof Promise) {
      // fail-open: Background tracking can reject after the import has committed.
      void result.catch(() => {});
    }
  } catch {
    // fail-open: A broken telemetry sink must never prompt a duplicate import.
  }
}
