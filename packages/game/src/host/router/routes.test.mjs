import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";
import { bindGameHost } from "../binding.ts";
import { gameArtifactPath, gamePortalRoot, replaceGameUrl, focusRunningTask, notifyGameBuild } from "../chrome/boundary.ts";
import { consumeSuperAgentHandoff, holdSuperAgentHandoff, queueSuperAgentHandoff, subscribeSuperAgentHandoff } from "./handoff.ts";
import { openWorkspaceLink, resolveWorkspaceLink } from "./workspaceLink.ts";
import { createGameRoute, gamePage, updateGamePage } from "./routes.ts";

function mounted(t, basePath = "/studios/game") {
  const window = new Window({ url: "https://shell.example" + basePath + "?source=feed#stage" });
  const { document } = window;
  const root = document.body.appendChild(document.createElement("main"));
  const portalRoot = root.appendChild(document.createElement("div"));
  const controller = new AbortController();
  const navigate = t.mock.fn(async () => {});
  const chrome = { navigate: t.mock.fn(async () => ({ ok: true, data: null })) };
  const notifyBuild = t.mock.fn(async () => true);
  const account = { subscribe: t.mock.fn(() => t.mock.fn()) };
  const host = { root, portalRoot, basePath, signal: controller.signal, chrome, account, notifyBuild };
  host.route = createGameRoute({ ...host, navigate });
  const off = bindGameHost(host);
  t.after(() => { controller.abort(); off(); return window.close(); });
  return { ...host, document, controller, navigate };
}

test("Game resolves game links, conversation restores and one-shot view parameters", () => {
  const url = new URL("https://shell.example/studios/game?game=g&game=b&id=old&view=news&source=feed#stage");
  assert.equal(gamePage(url).requestedGameId, "g");
  assert.equal(gamePage(url).browseGameNews, false);
  url.searchParams.delete("game");
  assert.equal(gamePage(url).requestedGameId, "old");
  url.searchParams.delete("id");
  assert.equal(gamePage(url).browseGameNews, true);
  const chat = updateGamePage(url, { chat: "two words" });
  assert.equal(chat, "/?source=feed&chat=two+words#stage");
  assert.equal(gamePage(new URL(chat, url)).isGameStudioRoute, false);
  assert.equal(updateGamePage(new URL(chat, url), { chat: null }), "/?source=feed#stage");
});

test("the router strips only the supplied basename and rejects escaping URLs", async (t) => {
  const { route, navigate, chrome, controller } = mounted(t, "/custom/game");
  replaceGameUrl("/custom/game?source=feed#part");
  assert.deepEqual(navigate.mock.calls[0].arguments, ["/?source=feed#part", { replace: true }]);
  for (const target of ["/custom/game2", "/studios/game", "https://outside.example/custom/game"]) {
    assert.throws(() => replaceGameUrl(target), /outside/);
  }
  for (const target of ["//host", "/../other", "/%2e%2e/other", "/custom/game"]) {
    await assert.rejects(route.go(target), /Invalid/);
  }
  await route.openProject("design", "a/b");
  assert.deepEqual(chrome.navigate.mock.calls[0].arguments, [{ to: "/motion/design/projects/a%2Fb" }]);
  chrome.navigate.mock.mockImplementation(async () => ({ ok: false }));
  await assert.rejects(route.openProject("motion", "x"), /unavailable/);
  controller.abort();
  await assert.rejects(route.go("/"), { name: "AbortError" });
});

test("focus, portals and background notices stay inside the active Game", (t) => {
  const { document, root, portalRoot, notifyBuild } = mounted(t);
  const task = '<div class="om-sa-sidebar"><button class="om-sa-chat-row-btn"><span data-state="running"></span></button></div>';
  document.body.insertAdjacentHTML("afterbegin", task);
  assert.equal(focusRunningTask(), false);
  root.insertAdjacentHTML("beforeend", task);
  assert.equal(focusRunningTask(), true);
  assert.equal(document.activeElement, root.querySelector("button"));
  assert.equal(gamePortalRoot(), portalRoot);
  Object.defineProperty(document, "hidden", { value: true });
  notifyGameBuild("Ready", "Launch", () => "c");
  assert.deepEqual(notifyBuild.mock.calls[0].arguments, ["c", "Ready · Launch"]);
});

test("handoffs are consumed once and expire on account change or remount", (t) => {
  const { account, controller } = mounted(t);
  const next = t.mock.fn();
  subscribeSuperAgentHandoff(next);
  const payload = { prompt: "new" };
  queueSuperAgentHandoff(payload);
  holdSuperAgentHandoff({ prompt: "old" });
  assert.equal(next.mock.callCount(), 1);
  assert.equal(consumeSuperAgentHandoff(), payload);
  assert.equal(consumeSuperAgentHandoff(), null);
  holdSuperAgentHandoff(payload);
  account.subscribe.mock.calls[0].arguments[0]();
  assert.equal(consumeSuperAgentHandoff(), null);
  holdSuperAgentHandoff(payload);
  controller.abort();
  assert.equal(account.subscribe.mock.calls[0].result.mock.callCount(), 1);
  mounted(t);
  assert.equal(consumeSuperAgentHandoff(), null);
});

test("the gateway prefix only affects artifact recognition", () => {
  for (const path of ["assets/a/versions/v/file", "games/g/play/index.html", "super-agent/file-content"]) {
    const gateway = new URL(path, "https://shell.example/api/game/");
    const historical = new URL(path, "https://studio.example/motion-api/");
    assert.equal(gameArtifactPath(gateway.pathname), new URL(path, "https://studio.example/api/").pathname);
    assert.equal(gameArtifactPath(historical.pathname), historical.pathname);
  }
  const unrelated = new URL("https://studio.example/api/games/g/play");
  assert.equal(gameArtifactPath(unrelated.pathname), unrelated.pathname);
});

test("chat links preserve the shell presentation and use the product router only for Game", async (t) => {
  const { route, navigate, chrome } = mounted(t);
  const current = route.current().href;
  const target = resolveWorkspaceLink("/settings/models?embed=1&sidebar=hidden", current);
  assert.equal(target.search, "");
  await openWorkspaceLink(target);
  assert.deepEqual(chrome.navigate.mock.calls[0].arguments, [{ to: "/settings/models" }]);
  await openWorkspaceLink(resolveWorkspaceLink("/game/app?game=1#play", current));
  assert.deepEqual(navigate.mock.calls[0].arguments, ["/?game=1#play", undefined]);
  for (const link of ["javascript:alert(1)", "https://shell.example/api/game/games", "https://other.example/settings", "#local"]) {
    assert.equal(resolveWorkspaceLink(link, current), null);
  }
  await assert.rejects(openWorkspaceLink(new URL("https://other.example/settings")), /Invalid/);
});

test("a publication stays pinned only while viewing the same game", () => {
  const url = new URL("https://shell.example/custom/game?id=old&templatePublicationId=release&via=share#stage");
  assert.equal(gamePage(url).requestedGamePublicationId, "release");
  const same = new URL(updateGamePage(url, { game: "old" }), url);
  assert.equal(gamePage(same).requestedGamePublicationId, "release");
  for (const patch of [{ game: "other" }, { chat: "next" }, { game: null }, { chat: null }]) {
    const next = new URL(updateGamePage(url, patch), url);
    assert.equal(next.searchParams.has("templatePublicationId"), false);
    assert.equal(next.searchParams.get("via"), "share");
    assert.equal(next.hash, "#stage");
  }
  url.searchParams.delete("id");
  assert.equal(gamePage(url).requestedGamePublicationId, undefined);
});
