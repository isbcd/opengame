import animatedUiKitPosterWebp from "../../../../../studio/public/editor-assets/epm-animated-ui-kit-poster.webp";
import animatedUiKitWebm from "../../../../../studio/public/editor-assets/epm-animated-ui-kit.webm";
import barChartSkylinePosterWebp from "../../../../../studio/public/editor-assets/epm-bar-chart-skyline-poster.webp";
import barChartSkylineWebm from "../../../../../studio/public/editor-assets/epm-bar-chart-skyline.webm";
import blurryTextSpinPosterWebp from "../../../../../studio/public/editor-assets/epm-blurry-text-spin-poster.webp";
import blurryTextSpinWebm from "../../../../../studio/public/editor-assets/epm-blurry-text-spin.webm";
import cardMediaWebp from "../../../../../studio/public/editor-assets/epm-card-media.webp";
import gameLanternfallThumbWebp from "../../../../../studio/public/editor-assets/epm-game-lanternfall-thumb.webp";
import gameStyleVoxelWebp from "../../../../../studio/public/editor-assets/epm-game-style-voxel.webp";
import glidePosterWebp from "../../../../../studio/public/editor-assets/epm-glide-poster.webp";
import glideWebm from "../../../../../studio/public/editor-assets/epm-glide.webm";
import gradientsHazePosterWebp from "../../../../../studio/public/editor-assets/epm-gradients-haze-poster.webp";
import gradientsHazeWebm from "../../../../../studio/public/editor-assets/epm-gradients-haze.webm";
import graphic1ThumbWebp from "../../../../../studio/public/editor-assets/epm-graphic-1-thumb.webp";
import hadalPlayPosterWebp from "../../../../../studio/public/editor-assets/epm-hadal-play-poster.webp";
import hadalPlayMp4 from "../../../../../studio/public/editor-assets/epm-hadal-play.mp4";
import happyFacesLandingPagePosterWebp from "../../../../../studio/public/editor-assets/epm-happy-faces-landing-page-poster.webp";
import happyFacesLandingPageWebm from "../../../../../studio/public/editor-assets/epm-happy-faces-landing-page.webm";
import jakeFigmaDrawPosterWebp from "../../../../../studio/public/editor-assets/epm-jake-figma-draw-poster.webp";
import jakeFigmaDrawMp4 from "../../../../../studio/public/editor-assets/epm-jake-figma-draw.mp4";
import motionHeroPosterWebp from "../../../../../studio/public/editor-assets/epm-motion-hero-poster.webp";
import motionHeroMp4 from "../../../../../studio/public/editor-assets/epm-motion-hero.mp4";
import remixLinearLoopsPosterWebp from "../../../../../studio/public/editor-assets/epm-remix-linear-loops-poster.webp";
import remixLinearLoopsMp4 from "../../../../../studio/public/editor-assets/epm-remix-linear-loops.mp4";
import spotifyNextLevelPosterWebp from "../../../../../studio/public/editor-assets/epm-spotify-next-level-poster.webp";
import spotifyNextLevelMp4 from "../../../../../studio/public/editor-assets/epm-spotify-next-level.mp4";
import stripImageThumbWebp from "../../../../../studio/public/editor-assets/epm-strip-image-thumb.webp";
import themesAnimatedGalleryPosterWebp from "../../../../../studio/public/editor-assets/epm-themes-animated-gallery-poster.webp";
import themesAnimatedGalleryWebm from "../../../../../studio/public/editor-assets/epm-themes-animated-gallery.webm";
import top1FigmaPosterWebp from "../../../../../studio/public/editor-assets/epm-top1-figma-poster.webp";
import top1FigmaMp4 from "../../../../../studio/public/editor-assets/epm-top1-figma.mp4";
import typeTrailPosterWebp from "../../../../../studio/public/editor-assets/epm-type-trail-poster.webp";
import typeTrailWebm from "../../../../../studio/public/editor-assets/epm-type-trail.webm";

// The sign-in promo reads production's entitlement media from the Game media CDN.
const files: Readonly<Record<string, string>> = {
  "animated-ui-kit-poster.webp": animatedUiKitPosterWebp,
  "animated-ui-kit.webm": animatedUiKitWebm,
  "bar-chart-skyline-poster.webp": barChartSkylinePosterWebp,
  "bar-chart-skyline.webm": barChartSkylineWebm,
  "blurry-text-spin-poster.webp": blurryTextSpinPosterWebp,
  "blurry-text-spin.webm": blurryTextSpinWebm,
  "card-media.webp": cardMediaWebp,
  "game-lanternfall-thumb.webp": gameLanternfallThumbWebp,
  "game-style-voxel.webp": gameStyleVoxelWebp,
  "glide-poster.webp": glidePosterWebp,
  "glide.webm": glideWebm,
  "gradients-haze-poster.webp": gradientsHazePosterWebp,
  "gradients-haze.webm": gradientsHazeWebm,
  "graphic-1-thumb.webp": graphic1ThumbWebp,
  "hadal-play-poster.webp": hadalPlayPosterWebp,
  "hadal-play.mp4": hadalPlayMp4,
  "happy-faces-landing-page-poster.webp": happyFacesLandingPagePosterWebp,
  "happy-faces-landing-page.webm": happyFacesLandingPageWebm,
  "jake-figma-draw-poster.webp": jakeFigmaDrawPosterWebp,
  "jake-figma-draw.mp4": jakeFigmaDrawMp4,
  "motion-hero-poster.webp": motionHeroPosterWebp,
  "motion-hero.mp4": motionHeroMp4,
  "remix-linear-loops-poster.webp": remixLinearLoopsPosterWebp,
  "remix-linear-loops.mp4": remixLinearLoopsMp4,
  "spotify-next-level-poster.webp": spotifyNextLevelPosterWebp,
  "spotify-next-level.mp4": spotifyNextLevelMp4,
  "strip-image-thumb.webp": stripImageThumbWebp,
  "themes-animated-gallery-poster.webp": themesAnimatedGalleryPosterWebp,
  "themes-animated-gallery.webm": themesAnimatedGalleryWebm,
  "top1-figma-poster.webp": top1FigmaPosterWebp,
  "top1-figma.mp4": top1FigmaMp4,
  "type-trail-poster.webp": typeTrailPosterWebp,
  "type-trail.webm": typeTrailWebm,
};

export const promoMediaFiles = Object.keys(files);

export function promoMedia(file: string): string {
  const url = files[file];
  if (!url) throw new Error("Unregistered promo media: " + file);
  return url;
}
