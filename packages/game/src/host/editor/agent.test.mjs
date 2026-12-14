import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { build } from "vite";

async function loadDialog(t) {
  const dir = mkdtempSync(join(import.meta.dirname, "agent-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, "entry.ts");
  writeFileSync(entry, 'export { AgentLaunchDialog } from "../agent"; export { GameHostProvider } from "../../context";');
  const views = {
    "./StudioToastLayer": "export function StudioToastLayer({ children }) { return children; }",
    "./StudioToast": 'import { createElement } from "react"; export function StudioToast({ onDismiss }) { return createElement("button", { onClick: onDismiss }, "Dismiss notification"); }',
    "../components/ui/toastErrorMessage": 'export const toastErrorMessage = String, TOAST_FALLBACK_MESSAGE = "Unknown";',
    "../motion/diagnostics": "export function recordBrowserDiagnostic() {}",
  };
  await build({
    configFile: false,
    logLevel: "silent",
    plugins: [{
      name: "test:settings-views", enforce: "pre",
      resolveId(source) { if (Object.hasOwn(views, source)) return "\0fixture:" + source; },
      load(id) { if (id.startsWith("\0fixture:")) return views[id.slice(9)]; },
    }],
    build: {
      outDir: join(dir, "dist"),
      lib: { entry, formats: ["es"], fileName: "entry" },
      rolldownOptions: { external: ["react", "react/jsx-runtime"] },
    },
  });
  return import(pathToFileURL(join(dir, "dist/entry.js")).href);
}

test("dismissing failed settings releases the same agent for another launch", async (t) => {
  const { GameHostProvider, AgentLaunchDialog } = await loadDialog(t);
  const window = new Window();
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(window.document.body.appendChild(window.document.createElement("div")));
  t.after(async () => {
    await act(async () => root.unmount());
    await window.close();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });
  const openSettings = t.mock.fn(async () => ({ ok: false }));
  const host = { signal: new AbortController().signal, chrome: { openSettings }, i18n: { useI18n: () => ({ t: String }) } };
  const close = t.mock.fn(() => root.render(null));
  const launch = () => root.render(createElement(GameHostProvider, { value: host },
    createElement(AgentLaunchDialog, { onClose: close })));
  for (let attempt = 1; attempt <= 2; attempt++) {
    await act(async () => launch());
    assert.equal(openSettings.mock.callCount(), attempt);
    const dismiss = window.document.querySelector("button");
    assert.ok(dismiss);
    await act(async () => dismiss.click());
    assert.equal(close.mock.callCount(), attempt);
    assert.equal(window.document.querySelector("button"), null);
    openSettings.mock.mockImplementation(async () => { throw new Error("Unavailable"); });
  }
});
