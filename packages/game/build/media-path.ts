import { resolve } from "node:path";
import { mediaKey, mediaOrigin, mediaPrefix } from "../../../shared/repository-media.ts";

export const root = resolve(import.meta.dirname, "../../..");

// Keep CSS masks and the loading canvas source local in both direct imports
// and the dynamic artwork glob. The CDN does not grant cross-origin reads.
export const inlineArtwork = new Set([
  "packages/design-system/brand/loading-mark.svg",
  "packages/design-system/brand/loading-wordmark.svg",
  "packages/design-system/brand/openmotion-logo.svg",
  "packages/design-system/providers/opendesign.svg",
]);

// Production's sign-in promo (studio/src/motion/EntitlementPromoView.tsx). Each clip has a poster.
const promoClips = ["animated-ui-kit.webm", "bar-chart-skyline.webm", "blurry-text-spin.webm", "glide.webm",
  "gradients-haze.webm", "hadal-play.mp4", "happy-faces-landing-page.webm", "jake-figma-draw.mp4", "motion-hero.mp4",
  "remix-linear-loops.mp4", "spotify-next-level.mp4", "themes-animated-gallery.webm", "top1-figma.mp4", "type-trail.webm"];
const promoImages = ["card-media.webp", "game-lanternfall-thumb.webp", "game-style-voxel.webp", "graphic-1-thumb.webp",
  "strip-image-thumb.webp"];
export const promoMedia = [...promoClips, ...promoClips.map(file => file.replace(/\.\w+$/, "-poster.webp")), ...promoImages]
  .map(file => "studio/public/editor-assets/epm-" + file).sort();

// SVG is restricted to the design system. Do not expand repository downloads
// to support arbitrary SVG uploads.
export function mediaUrl(path: string, sha256: string) {
  const key = /^packages\/design-system\/(?:brand|platforms|providers(?:\/models)?)\/[\w.-]+\.svg$/.test(path)
    ? mediaPrefix + sha256 + ".svg" : mediaKey(sha256, path);
  return mediaOrigin + "/" + key;
}
