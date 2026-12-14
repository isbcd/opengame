import { getGameHost } from "../binding.ts";

export function getGameRoot(): ParentNode {
  return getGameHost().root;
}

export function gamePortalRoot(): HTMLElement {
  return getGameHost().portalRoot;
}

export function gameStageAnchor(): HTMLElement {
  return getGameHost().root;
}

export function focusRunningTask(): boolean {
  return getGameHost().route.focusRunningTask();
}

export function currentGameUrl(): URL {
  return getGameHost().route.current();
}

export function replaceGameUrl(url: string | URL): void {
  const { basePath, route } = getGameHost();
  const current = route.current();
  const next = new URL(url, current);
  if (next.origin !== current.origin || (next.pathname !== basePath && !next.pathname.startsWith(basePath + "/"))) {
    throw new Error("Game URL is outside the mounted route");
  }
  const path = next.pathname.slice(basePath.length) || "/";
  void route.go(path + next.search + next.hash, { replace: true });
}

// Match stored Studio links and mounted gateway URLs without changing the request.
export function gameArtifactPath(pathname: string): string {
  return pathname.replace(/^(\/api)\/game(?=\/)/, "$1");
}

export function notifyGameBuild(title: string, body: string, getChatId: () => string | null): void {
  const host = getGameHost();
  if (!host.root.ownerDocument.hidden) return;
  const chatId = getChatId();
  if (chatId) void host.notifyBuild(chatId, [title, body].filter(Boolean).join(" · "));
}

export function gameKeyframe(name: string): string {
  return "game-" + name;
}
