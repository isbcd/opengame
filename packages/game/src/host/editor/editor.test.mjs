import assert from "node:assert/strict";
import { test } from "node:test";
import { Window } from "happy-dom";
import { bindGameHost } from "../binding.ts";
import { getStudioSaveStatusCode } from "./diagnostics.ts";
import { designClient } from "./design.ts";
import { canvasPresets } from "./ratios.ts";
import { canvasPresets as source } from "../../../../../shared/composition-canvas.ts";
import { externalPage, isolatedPreviewOrigin } from "./preview.ts";

test("the schema keeps the same ratios without loading composition code in Game", () => {
  assert.deepEqual(canvasPresets, source.map(({ ratio }) => ({ ratio })));
});

test("unavailable design operations reject instead of returning empty data or pretending to create a project", async () => {
  for (const action of Object.values(designClient)) await assert.rejects(action(), /requires Design Studio/);
});

test("save errors retain HTTP status reporting without sending telemetry", () => {
  assert.equal(getStudioSaveStatusCode({ cause: { status: 409 } }), 409);
  assert.equal(getStudioSaveStatusCode({ statusCode: Infinity, status_code: 403 }), 403);
  const outer = {};
  outer.cause = { cause: outer };
  assert.equal(getStudioSaveStatusCode(outer), undefined);
});

test("only an isolated configured origin can authorize a preview", (t) => {
  const window = new Window({ url: "https://shell.example/studios/game" });
  t.after(() => window.close());
  const { document } = window;
  t.after(bindGameHost({ root: document.body, signal: new AbortController().signal }));
  assert.equal(isolatedPreviewOrigin(), undefined);
  const meta = document.head.appendChild(document.createElement("meta"));
  meta.name = "openmotion-preview-origin";
  for (const url of ["https://shell.example", "https://preview.example/path", "http://preview.example",
    "https://user@preview.example", "javascript:void(0)"]) {
    meta.content = url;
    assert.equal(isolatedPreviewOrigin(), undefined);
  }
  meta.content = "https://preview.example/";
  assert.equal(isolatedPreviewOrigin(), "https://preview.example");
  assert.equal(externalPage("https://www.example/page"), "https://www.example/page");
  assert.equal(externalPage("data:text/html,test"), undefined);
});
