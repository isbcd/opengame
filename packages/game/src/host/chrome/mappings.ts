import type { HostMapping } from "../../../build/resolve-host.ts";

export default [
  { from: "studio/src/gameHostBoundary/chrome.ts", to: "./boundary.ts", exports: ["getGameRoot"] },
] as const satisfies readonly HostMapping[];
