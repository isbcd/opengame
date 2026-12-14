import repository from "./repository.json" with { type: "json" };
import { useEffect, useRef, useState } from "react";
import { getGameHost } from "../binding.ts";
import type { BoundGameHost } from "../types.ts";

export const GAME_GITHUB_REPOSITORY = `https://github.com/${repository.slug}`;
const stars = new WeakMap<BoundGameHost, { until: number; value: Promise<number> }>();

export function readRepositoryStars() {
  const host = getGameHost();
  const cached = stars.get(host);
  if (cached && cached.until > Date.now()) return cached.value;
  const value = host.api.request(`https://api.github.com/repos/${repository.slug}`, {
    credentials: "omit", signal: AbortSignal.timeout(5000),
  }).then(async (response) => {
    if (!response.ok) throw new Error("GitHub unavailable");
    const count = (await response.json()).stargazers_count;
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid star count");
    return count as number;
  }).catch(() => cached?.value ?? repository.snapshot);
  stars.set(host, { until: Date.now() + 300_000, value });
  return value;
}

// Only the immutable archive needs conversion from octet-stream to playable MP4.
const archive = /^https:\/\/raw\.githubusercontent\.com\/nexu-io\/openmotion\/[0-9a-f]{40}\/studio\/src\/motion\/skill-covers\//;

export function useSkillPreview(url: string | undefined, active: boolean, onFailure?: (failed: boolean) => void) {
  const [source, setSource] = useState<{ key: string; objectUrl: string }>();
  const failure = useRef(onFailure);
  failure.current = onFailure;
  const key = active && url && archive.test(url) ? url : undefined;
  useEffect(() => {
    if (!key) return;
    const { api, signal } = getGameHost();
    const controller = new AbortController();
    const scope = AbortSignal.any([controller.signal, signal, AbortSignal.timeout(15000)]);
    let objectUrl: string | undefined;
    void api.request(key, { signal: scope, credentials: "omit", redirect: "error" }).then(async (response) => {
      if (!response.ok) throw new Error("Preview unavailable");
      const data = await response.blob();
      scope.throwIfAborted();
      objectUrl = URL.createObjectURL(new Blob([data], { type: "video/mp4" }));
      setSource({ key, objectUrl });
    }).catch(() => {
      if (!controller.signal.aborted && !signal.aborted) failure.current?.(true);
    });
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setSource(undefined);
    };
  }, [key]);
  if (!active) return undefined;
  if (!key) return url;
  return source?.key === key ? source.objectUrl : undefined;
}
