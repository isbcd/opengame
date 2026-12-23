// @vitest-environment happy-dom
import { act, Suspense } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { installReactActEnvironment, mountReactHarness } from "../hooks/domSelectionTestHarness";
import { preloadableComponent } from "./preloadableComponent";
import { preloadableLazyWithChunkReload } from "./chunkReload";

installReactActEnvironment();
afterEach(() => { document.body.innerHTML = ""; });

it("opens an already warmed view synchronously without flashing the fallback", async () => {
  const importer = vi.fn(async () => ({ default: ({ title }: { title: string }) => <b>{title}</b> }));
  const { load, Component } = preloadableComponent(importer);
  await load();
  const root = mountReactHarness(<Suspense fallback="loading"><Component title="export" /></Suspense>);
  expect(document.body.textContent).toBe("export");
  expect(importer).toHaveBeenCalledOnce();
  act(() => root.unmount());
});

it("uses Suspense for a cold view and keeps its contents when the parent rerenders", async () => {
  const view = { default: () => <input defaultValue="draft" /> };
  let finish!: (value: typeof view) => void;
  const { Component } = preloadableComponent(() => new Promise<typeof view>(resolve => { finish = resolve; }));
  const render = () => <Suspense fallback="loading"><Component /></Suspense>;
  const root = mountReactHarness(render());
  expect(document.body.textContent).toBe("loading");
  await act(async () => finish(view));
  const input = document.querySelector("input")!;
  input.value = "in progress";
  act(() => root.render(render()));
  expect(document.querySelector("input")).toBe(input);
  expect(input.value).toBe("in progress");
  act(() => root.unmount());
});

const retryStyle = vi.fn(async (_batch: unknown) => {});
vi.doMock("../router/retryPageStyle", () => ({ retryPageStyle: retryStyle }));

it.each(["panel", "lazy"])("restores the %s stylesheet before showing the component", async kind => {
  const url = new URL("/panel.css", location.href).href;
  const reason = new Error("Unable to preload CSS for " + url);
  const styleBatch = [[{ status: "rejected", reason }], {}];
  const importer = vi.fn(async () => ({ default: () => <b>ready</b> }))
    .mockRejectedValueOnce(Object.assign(new Error(reason.message), { styleBatch }));
  const { load, Component } = kind === "panel" ? preloadableComponent(importer) : (() => {
    const Lazy = preloadableLazyWithChunkReload(importer);
    return { Component: Lazy, load: () => Lazy.preload() };
  })();
  retryStyle.mockClear();
  if (kind === "panel") await expect(load()).rejects.toThrow("Unable to preload CSS");
  else await load();
  expect(retryStyle).not.toHaveBeenCalled();
  const root = mountReactHarness(<Suspense fallback="loading"><Component /></Suspense>);
  try {
    await act(async () => vi.dynamicImportSettled());
    expect(retryStyle).toHaveBeenCalledExactlyOnceWith(styleBatch);
    expect(document.body.textContent).toBe("ready");
  } finally {
    act(() => root.unmount());
  }
});
