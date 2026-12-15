import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeHost } from "@opendesignai/contracts/testing";
import { act } from "react";

export function checkAvailability({ browser, entry, manifest }) {
  const capabilities = [...manifest.od.capabilities, ...manifest.od.optionalCapabilities];
  for (const mode of ["missing", "degraded"]) {
    const offer = id => mode === "missing"
      ? { capabilities: capabilities.filter(value => value !== id) }
      : { status: { [id]: "degraded" } };

    test(`a ${mode} session offers retry without sending or discarding the composer`, async t => {
      const { document } = browser(t, "/studios/game?mode=game");
      const element = document.body.appendChild(document.createElement("div"));
      const host = createFakeHost({
        product: manifest.name, ...offer("session@1"), state: { account: { state: "unavailable" } },
      });
      const { mount } = await import(entry);
      let handle;
      await act(async () => { handle = await mount(element, host.context()); });
      try {
        const action = () => element.querySelector(".om-sa-send-btn");
        const editor = element.querySelector('[contenteditable="true"]');
        assert.ok(editor);
        assert.equal(action()?.getAttribute("aria-label"), "Retry");
        assert.equal(action().disabled, false);
        host.state.account = { state: "signed-out" };
        await act(async () => { action().click(); });
        assert.equal(action()?.getAttribute("aria-label"), mode === "missing" ? "Retry" : "Sign in to send");
        assert.equal(element.querySelector('[contenteditable="true"]'), editor);
        assert.ok(!host.calls.some(call => call.method === "requestSignIn"));
        assert.ok(!host.calls.some(call => call.capability === "billing@1"));
      } finally {
        await act(async () => handle.unmount());
      }
      assert.equal(host.activeSubscriptions(), 0);
    });

    test(`a ${mode} billing capability keeps the signed-in composer usable`, async t => {
      const { document } = browser(t, "/studios/game?mode=game");
      const element = document.body.appendChild(document.createElement("div"));
      t.mock.method(Date, "now", () => Date.parse("2026-12-15T12:00:00Z"));
      const host = createFakeHost({
        product: manifest.name, ...offer("billing@1"),
        state: { account: { state: "signed-in", user: { id: "owner" } }, billing: { available: false } },
      });
      const { mount } = await import(entry);
      let handle;
      await act(async () => { handle = await mount(element, host.context()); });
      try {
        assert.equal(element.querySelector(".om-sa-send-btn")?.getAttribute("aria-label"), "Send");
        await act(async () => { element.querySelector(".om-sa-model-trigger").click(); });
        const upgrade = () => document.querySelector(".om-sa-model-yearend-cta");
        assert.equal(upgrade(), null);
        await act(async () => { host.emit("billing@1", "summaryChanged", { available: true, plan: "free" }); });
        assert.equal(Boolean(upgrade()), mode === "degraded");
        await act(async () => { host.emit("billing@1", "summaryChanged", { available: false }); });
        assert.equal(upgrade(), null);
        const calls = host.calls.filter(call => call.capability === "billing@1");
        if (mode === "missing") assert.deepEqual(calls, []);
        else {
          assert.ok(calls.some(call => call.method === "getSummary"));
          assert.ok(calls.some(call => call.kind === "subscribe"));
        }
        assert.equal(host.state.billingFlows.length, 0);
      } finally {
        await act(async () => handle.unmount());
      }
      assert.equal(host.activeSubscriptions(), 0);
    });
  }
}
