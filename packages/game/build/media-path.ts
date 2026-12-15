import { resolve } from "node:path";
import { mediaKey, mediaOrigin, mediaPrefix } from "../../../shared/repository-media.ts";

export const root = resolve(import.meta.dirname, "../../..");

// SVG is restricted to the design system. Do not expand repository downloads
// to support arbitrary SVG uploads.
export function mediaUrl(path: string, sha256: string) {
  const key = /^packages\/design-system\/(?:brand|platforms|providers(?:\/models)?)\/[\w.-]+\.svg$/.test(path)
    ? mediaPrefix + sha256 + ".svg" : mediaKey(sha256, path);
  return mediaOrigin + "/" + key;
}
