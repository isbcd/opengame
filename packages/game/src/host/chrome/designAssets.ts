export { brand, platformIcons, providerIcons, modelBrandId } from "../../../../design-system/index.js";

// The build pins each dynamic mark to its release digest. The development
// shell serves the same source files locally without a CDN dependency.
const artwork = import.meta.glob<string>([
  "../../../../design-system/{providers,platforms,brand}/*.svg",
  "../../../../design-system/providers/models/*.svg",
], {
  query: "?url&no-inline", import: "default", eager: true,
});

export function designSystemAsset(name: string): string {
  const href = artwork["../../../../design-system/" + name];
  if (!href) throw new Error("Unknown Game artwork: " + name);
  return href;
}
