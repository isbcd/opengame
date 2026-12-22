// Telemetry runs on the write path, including after commit. Never let an observer
// change the import result or cause clients to retry an already committed write.
export function observeArchiveImport(emit: () => unknown): void {
  try {
    const result = emit();
    if (result instanceof Promise) void result.catch(() => {});
  } catch {
    // Reporting the failure through the same sink could fail again.
  }
}
