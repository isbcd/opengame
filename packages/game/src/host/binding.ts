import type { GameHost, Off } from "./types.ts";

let active: GameHost | undefined;

// Non-React adapters capture this once when starting work. Never look up a
// replacement mount from a completion callback.
export function getGameHost(): GameHost {
  if (!active || active.signal.aborted) throw new Error("Game host is not mounted");
  return active;
}

export function isCurrentGameHost(host: GameHost): boolean {
  return active === host && !host.signal.aborted;
}

export function bindGameHost(host: GameHost): Off {
  host.signal.throwIfAborted();
  if (active) throw new Error("Game host is already mounted");
  active = host;
  let released = false;
  function release() {
    if (released) return;
    released = true;
    host.signal.removeEventListener("abort", release);
    if (active === host) active = undefined;
  }
  host.signal.addEventListener("abort", release, { once: true });
  return release;
}
