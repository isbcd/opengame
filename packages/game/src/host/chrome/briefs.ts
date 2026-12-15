import href from "../../../../../shared/community-game-briefs.json?url&no-inline";
import type { GameHost } from "../types.ts";

// Community prompts are immutable release data, shared by all accounts.
// The synchronous prompt builder reads this map only after a remix is requested.
const briefs: Record<string, unknown> = Object.create(null);
export default briefs;

export async function loadCommunityBriefs(host: Pick<GameHost, "api" | "signal">) {
  host.signal.throwIfAborted();
  if (Object.keys(briefs).length) return;
  const response = await host.api.request(new URL(href, import.meta.url), {
    credentials: "omit", redirect: "error", signal: host.signal,
  });
  if (!response.ok) throw new Error("Failed to load templates");
  const data = await response.json();
  host.signal.throwIfAborted();
  if (!data || typeof data !== "object" || Array.isArray(data) || !Object.keys(data).length) {
    throw new Error("Invalid community template catalog");
  }
  Object.assign(briefs, data);
}
