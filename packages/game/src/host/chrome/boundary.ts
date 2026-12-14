import { getGameHost } from "../binding.ts";

export function getGameRoot(): ParentNode {
  return getGameHost().root;
}
