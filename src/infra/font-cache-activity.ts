/**
 * Dependency-free signal between preview font embedding and the API scratch disk guard.
 *
 * `@hyperframes/core` writes every downloaded font subset to disk and reads it back within the same
 * embedding call. The guard uses the in-flight count to avoid deleting files an active call still
 * needs, and the idle listener to trim the cache right after a burst instead of waiting for its timer.
 */
let inFlight = 0;
let idleListener: (() => void) | undefined;

export function fontCacheWritesInFlight(): number {
  return inFlight;
}

/** Registers the single idle listener; returns a function that removes it. */
export function onFontCacheIdle(listener: () => void): () => void {
  idleListener = listener;
  return () => {
    if (idleListener === listener) idleListener = undefined;
  };
}

export async function trackFontCacheWrites<T>(fn: () => Promise<T>): Promise<T> {
  inFlight += 1;
  try {
    return await fn();
  } finally {
    inFlight -= 1;
    if (inFlight === 0) idleListener?.();
  }
}
