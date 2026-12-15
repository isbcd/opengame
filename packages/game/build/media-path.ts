import { resolve } from "node:path";
import { mediaKey, mediaOrigin, mediaPrefix } from "../../../shared/repository-media.ts";

export const root = resolve(import.meta.dirname, "../../..");

// These marks also appear in the dynamic artwork glob. Keep both uses local
// so a CSS mask never depends on a cross-origin image response.
export const localMasks = new Set([
  "packages/design-system/brand/loading-mark.svg",
  "packages/design-system/brand/openmotion-logo.svg",
  "packages/design-system/providers/opendesign.svg",
]);

// SVG is restricted to the design system. Do not expand repository downloads
// to support arbitrary SVG uploads.
export function mediaUrl(path: string, sha256: string) {
  const key = /^packages\/design-system\/(?:brand|platforms|providers(?:\/models)?)\/[\w.-]+\.svg$/.test(path)
    ? mediaPrefix + sha256 + ".svg" : mediaKey(sha256, path);
  return mediaOrigin + "/" + key;
}
