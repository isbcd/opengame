/**
 * Dependency-free signal between preview font embedding and the API scratch disk guard.
 *
 * `@hyperframes/core` writes every downloaded font subset to disk and reads it back within the same
 * embedding call. It logs one `(cached to <dir>)` line per family it served, whether the subsets came
 * from disk or the network. The guard uses those lines to learn which family directories a preview
 * used, the in-flight count to avoid deleting files an active call still needs, and the idle signal to
 * trim the cache right after a burst instead of waiting for its timer.
 */

export interface FontEmbedLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface FontCacheListener {
  /** Family cache directories served by one completed embedding call. */
  used(dirs: readonly string[]): void;
  /** The last in-flight embedding call finished. */
  idle(): void;
}

let inFlight = 0;
let listener: FontCacheListener | undefined;

const CACHED_TO = /\(cached to (.+)\)\s*$/;

export function fontCacheWritesInFlight(): number {
  return inFlight;
}

/** Registers the single listener; returns a function that removes it. */
export function setFontCacheListener(next: FontCacheListener): () => void {
  listener = next;
  return () => {
    if (listener === next) listener = undefined;
  };
}

/**
 * Runs one font embedding call. Pass the provided logger to the font library: it keeps the library's
 * default stderr output and records which family directories the call used.
 */
export async function trackFontCacheWrites<T>(fn: (logger: FontEmbedLogger) => Promise<T>): Promise<T> {
  const dirs = new Set<string>();
  const logger: FontEmbedLogger = {
    info(message) {
      const match = CACHED_TO.exec(message);
      if (match) dirs.add(match[1]);
      console.error(`[INFO] ${message}`);
    },
    warn(message) {
      console.warn(`[WARN] ${message}`);
    },
  };
  inFlight += 1;
  try {
    return await fn(logger);
  } finally {
    inFlight -= 1;
    if (dirs.size > 0) listener?.used([...dirs]);
    if (inFlight === 0) listener?.idle();
  }
}
