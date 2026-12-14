import type { HostMapping } from "../../../build/resolve-host.ts";

export default [
  { from: "studio/src/utils/platformHost.ts", to: "./platformHost.ts", exports: ["isDesktopApp", "getDesktopBridge"] },
  { from: "studio/src/motion/WorkspaceChromeContext.ts", to: "./workspace.tsx", exports: ["useOptionalWorkspaceChrome"] },
  { from: "studio/src/motion/WorkspaceBack.tsx", to: "./workspace.tsx", exports: ["WorkspaceBack"] },
  {
    from: "studio/src/gameHostBoundary/chrome.ts",
    to: "./boundary.ts",
    exports: ["getGameRoot", "gamePortalRoot", "gameStageAnchor", "focusRunningTask", "currentGameUrl",
      "replaceGameUrl", "gameArtifactPath", "notifyGameBuild", "gameKeyframe"],
  },
] as const satisfies readonly HostMapping[];
