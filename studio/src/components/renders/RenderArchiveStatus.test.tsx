// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RenderArchiveStatus } from "./RenderArchiveStatus";
import { readRenderArchive, serverRenderJobs, type RenderArchive } from "./renderQueueState";

const mode = vi.hoisted(() => ({ cloud: true }));
vi.mock("../../i18n/I18n", () => ({ useI18n: () => ({ t: (text: string) => text }) }));
vi.mock("../../utils/cloudRuntime", async importOriginal => ({
  ...await importOriginal<typeof import("../../utils/cloudRuntime")>(),
  useCloudDisklessMode: () => mode.cloud,
}));
vi.mock("../../motion/WorkspaceChromeContext", () => ({ useOptionalWorkspaceChrome: () => null }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement;
let root: Root;
const onError = vi.fn();
const button = (label: string) => [...host.querySelectorAll("button")].find(node => node.textContent === label);
const render = (archive?: RenderArchive) => act(() => root.render(
  <RenderArchiveStatus jobId="export-1" archive={archive} onError={onError} />,
));

beforeEach(() => {
  mode.cloud = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  onError.mockReset();
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

describe("export library save status", () => {
  it("reads the save status from the render list and drops malformed values", () => {
    const [job] = serverRenderJobs([{ id: "export-1", filename: "a.mp4", status: "complete", archive: { state: "completed", assetId: "a1", versionId: "v1", updatedAt: 5 } }]);
    expect(job.archive).toEqual({ state: "completed", assetId: "a1", versionId: "v1", updatedAt: 5 });
    expect(readRenderArchive({ state: "unknown" })).toBeUndefined();
    expect(serverRenderJobs([{ id: "export-2", filename: "b.mp4" }])[0]).not.toHaveProperty("archive");
  });

  it("shows a completed save without offering to save again", () => {
    render({ state: "completed", assetId: "a1", versionId: "v1", updatedAt: Date.now() });
    expect(host.textContent).toContain("Saved to Assets");
    expect(button("Try again")).toBeUndefined();
    expect(button("Save to Assets")).toBeUndefined();
  });

  it("retries a failed save through the export API and shows the queued save", async () => {
    vi.useFakeTimers();
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ archive: { state: "queued", updatedAt: Date.now() } }), { status: 202 }));
    render({ state: "failed", errorCode: "STORAGE_ERROR", updatedAt: Date.now() });
    expect(host.textContent).toContain("Could not save to Assets");
    await act(async () => { button("Try again")!.click(); });
    expect(fetch).toHaveBeenCalledWith("/motion-api/exports/export-1/archive", expect.objectContaining({ method: "POST" }));
    expect(host.textContent).toContain("Saving to Assets…");
    expect(onError).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("explains an oversized video and offers no retry", () => {
    render({ state: "failed", errorCode: "ASSET_TOO_LARGE", updatedAt: Date.now() });
    expect(host.textContent).toContain("Too large to save to Assets");
    expect(button("Try again")).toBeUndefined();
  });

  it("offers a manual retry for a save left queued for more than ten minutes", () => {
    vi.useFakeTimers();
    render({ state: "queued", updatedAt: Date.now() - 11 * 60_000 });
    expect(button("Try again")).toBeDefined();
    vi.useRealTimers();
  });

  it("renders nothing outside the cloud", () => {
    mode.cloud = false;
    render({ state: "completed", updatedAt: Date.now() });
    expect(host.textContent).toBe("");
  });
});
