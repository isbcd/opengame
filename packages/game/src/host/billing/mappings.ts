import type { HostMapping } from "../../../build/resolve-host.ts";

export default [
  { from: "studio/src/motion/campaignAttribution.ts", to: "./campaignAttribution.ts", exports: ["YEAR_END_CAMPAIGN"] },
] as const satisfies readonly HostMapping[];
