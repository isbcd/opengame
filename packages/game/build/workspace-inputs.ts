import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { normalizePath } from "vite";
import { isDisplayableCommunityItem, type CommunityFeedItem } from "../../../shared/game-community-feed.ts";

const root = resolve(import.meta.dirname, "../../..");
const motion = resolve(root, "studio/src/motion");

const communityFeed: CommunityFeedItem[] = JSON.parse(readFileSync(resolve(root, "shared/game-community-feed.json"), "utf8"));

export const gameDefines = {
  __GAME_COMMUNITY_ITEM_IDS__: JSON.stringify(communityFeed.filter(isDisplayableCommunityItem).map(item => item.id)),
  __OM_BUILD_PRODUCT__: JSON.stringify("opengame"),
};

// Exact source files used by Game. Non-Game views can still be reached through
// lazy imports, so all imports of each reviewed file are checked separately.
export const workspaceInputs = new Set([
  "AssetHoverVideo.tsx", "HorizontalRail.tsx", "RouteSurfaceFallback.tsx", "settingsPrimitives.tsx",
  "creationModels.ts", "creativeStudios.ts", "generationLabels.ts", "imageMenuModels.ts",
  "modelHubMeta.ts", "studioDestinations.ts", "model-hubs/fableCollection.ts",
  "modelPreviewRenderer.ts", "modelPreviewMeshopt.js",
  "ModelAssetPreview.tsx", "modelThumbnail.ts", "modelPreviewSource.ts", "modelAssetPreview.css",
  "gameAssetPreview/index.ts", "gameAssetPreview/GameAssetPreview.tsx", "gameAssetPreview/InspectorControls.tsx",
  "gameAssetPreview/InterchangePreview.tsx", "gameAssetPreview/SpritePreview.tsx", "gameAssetPreview/TiledMap.ts",
  "gameAssetPreview/TiledMapPreview.tsx", "gameAssetPreview/atlas.ts", "gameAssetPreview/formats.ts",
  "gameAssetPreview/loadInterchange.js", "gameAssetPreview/modelStage.js", "gameAssetPreview/skeletonStage.js",
  "p2Deferred.ts", "useCoveredTemplates.ts", "templateCollectionRoutes.ts", "templateCollections.ts",
  "templateDiscovery.ts", "templateDiscoveryTaxonomy.ts", "templatePurposeAliases.json",
  "waveform.ts",
].map((name) => normalizePath(resolve(motion, name))));
