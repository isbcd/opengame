// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetAccountSummaryCacheForTest } from "../../motion/AccountSettings";
import { bindChatAccount } from "../../motion/chatOwner";
import { dispatchPrivateAccountChanged, setPrivateSwrIdentity } from "../../motion/swrCache";
import { setCachedCloudDisklessMode, setCloudAuthHint } from "../../utils/cloudRuntime";
import { RENDER_ARCHIVE_UPDATED_EVENT, RenderArchiveStatus } from "./RenderArchiveStatus";
import { mountRenderQueue } from "./renderQueueTestHarness";
import { useRenderQueue } from "./useRenderQueue";

vi.mock("./useFfmpegStatus", () => ({
  useFfmpegStatus: () => ({ status: { ok: true }, checking: false, recheck: vi.fn() }),
}));
const actions = ["header", "composition_card", "export_panel", "save", "retry"] as const;
const first = { user: "alice", workspace: "shared", label: "Alice" };
const second = { ...first, user: "bob", label: "Bob" };
const other = { ...first, workspace: "other" };
const summary = () => Response.json({ authenticated: true, user: { id: first.user }, activeWorkspace: { id: first.workspace } });
const success = () => Response.json({ jobId: "accepted", archive: { state: "queued", updatedAt: Date.now() } }, { status: 202 });
const publish = (account: typeof first) => {
  setPrivateSwrIdentity({ userId: account.user, workspaceId: account.workspace });
  bindChatAccount({ state: "signed-in", userId: account.user, activeWorkspace: {
    id: account.workspace, name: account.workspace, role: "editor", slug: account.workspace,
  } } as Parameters<typeof bindChatAccount>[0]);
  dispatchPrivateAccountChanged(false);
};

let cleanup: () => void;
beforeEach(() => {
  setCachedCloudDisklessMode(true);
  vi.stubGlobal("EventSource", class { close() {} addEventListener() {} });
});
afterEach(() => {
  cleanup?.();
  resetAccountSummaryCacheForTest();
  setPrivateSwrIdentity(null);
  setCachedCloudDisklessMode(null);
  vi.unstubAllGlobals();
});

async function mount(action: typeof actions[number]) {
  const read = vi.fn(async () => summary());
  const post = vi.fn(async (_headers: Headers) => success());
  const wait = vi.fn(async () => {});
  const access = vi.fn(async (_url: string, _headers: Headers, _signal?: AbortSignal | null) => Response.json({ canWrite: true }));
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.includes("/account/summary")) return read();
    if (init?.method === "POST") return post(new Headers(init.headers));
    if (url.includes("checkWrite=")) return access(url, new Headers(init?.headers), init?.signal);
    return Response.json({ renders: [] });
  });
  const onError = vi.fn();
  const updated = vi.fn();
  const archive = action === "save" || action === "retry";
  const host = document.createElement("div");
  const root = createRoot(host);
  window.addEventListener(RENDER_ARCHIVE_UPDATED_EVENT, updated);
  const queue = mountRenderQueue((id, ref) => useRenderQueue(id, ref, wait), "shared");
  await act(async () => {
    if (archive) root.render(<RenderArchiveStatus jobId="job" projectId="shared" onError={onError}
      archive={action === "save" ? null : { state: "failed", updatedAt: 1 }} />);
  });
  cleanup = () => {
    queue.unmount();
    window.removeEventListener(RENDER_ARCHIVE_UPDATED_EVENT, updated);
    act(() => root.unmount());
  };
  return {
    read, post, wait, access,
    busy: () => archive ? host.querySelector("button")!.disabled : queue.api().exportBusy,
    click: () => archive ? host.querySelector("button")!.click() : queue.api().startRender({ origin: action, engine: "server" }),
    error: () => archive ? onError.mock.calls[0]?.[0] : queue.api().actionError,
    results: () => archive ? updated.mock.calls.length : queue.api().jobs.length,
    queued: () => archive ? host.textContent?.includes("Saving to Assets") : queue.api().jobs[0]?.id === "accepted",
    jobs: () => queue.api().jobs,
  };
}

for (const action of actions) {
  for (const phase of ["summary", "receipt", ...(["save", "retry"].includes(action) ? [] : ["save"])]) {
    it.each(["same", "account", "workspace", "return", "relogin"])(action + " during " + phase + " with %s", async change => {
      const page = await mount(action);
      const pending = Promise.withResolvers<Response>();
      const saved = Promise.withResolvers<void>();
      if (phase === "save") {
        publish(first);
        page.wait.mockReturnValueOnce(saved.promise);
      } else if (phase === "summary") page.read.mockReturnValueOnce(pending.promise);
      else page.post.mockReturnValueOnce(pending.promise);
      await act(async () => { void page.click(); });
      await vi.waitFor(() => expect(phase === "summary" ? page.read : phase === "save" ? page.wait : page.post).toHaveBeenCalledTimes(1));
      if (phase !== "receipt") expect(page.post).not.toHaveBeenCalled();
      await act(async () => {
        if (change === "return") publish(second);
        if (change === "relogin") {
          publish(first);
          setPrivateSwrIdentity(null);
          bindChatAccount(null);
        }
        publish(change === "account" ? second : change === "workspace" ? other : first);
        saved.resolve();
        pending.resolve(phase === "receipt" ? success() : summary());
      });
      expect(page.results()).toBe(change === "same" ? 1 : 0);
      if (phase !== "receipt" && ["return", "relogin"].includes(change)) expect(page.post).not.toHaveBeenCalled();
      if (change === "same") {
        expect(page.queued()).toBe(true);
        expect(page.post).toHaveBeenCalledTimes(1);
        expect(page.error()).toBeFalsy();
      }
      for (const [headers] of page.post.mock.calls) {
        expect(headers.get("x-studio-draft-user-id")).toBe("alice");
        expect(headers.get("x-studio-draft-workspace-id")).toBe("shared");
      }
    });
  }
  it.each([second, other])(action + " reports a refusal for $label in $workspace without replay", async current => {
    const page = await mount(action);
    publish(first);
    const code = current.user === first.user ? "DRAFT_WORKSPACE_MISMATCH" : "DRAFT_OWNER_MISMATCH";
    page.post.mockResolvedValueOnce(Response.json({ code, current }, { status: 409 }));
    await act(async () => { await page.click(); });
    expect(page.results()).toBe(0);
    expect(page.error()).toContain(current === second ? "Bob" : "Switch back");
    expect(page.post).toHaveBeenCalledTimes(1);
    if (current === second) {
      expect(page.error()).toContain("Sending again");
      const [url, headers] = page.access.mock.calls[0];
      expect(url).toContain(["save", "retry"].includes(action) ? "checkWrite=archive&jobId=job" : "checkWrite=render");
      expect(headers.get("x-studio-draft-user-id")).toBe(second.user);
      await act(async () => { await page.click(); });
      expect(page.post.mock.calls[1][0].get("x-studio-draft-user-id")).toBe("bob");
      expect(page.post).toHaveBeenCalledTimes(2);
      expect(page.queued()).toBe(true);
    }
  });
  it.each(["private", "denied", "unknown", "offline"])(action + " keeps the original owner for %s resources", async reason => {
    const page = await mount(action);
    publish(first);
    const current = reason === "private" ? { ...second, workspace: other.workspace } : second;
    page.post.mockImplementation(async () => Response.json({ code: "DRAFT_OWNER_MISMATCH", current }, { status: 409 }));
    if (reason === "offline") page.access.mockRejectedValue(new Error("offline"));
    if (reason === "denied") page.access.mockResolvedValue(Response.json({}, { status: 403 }));
    if (reason === "unknown") page.access.mockResolvedValue(Response.json({ renders: [] }));
    await act(async () => { await page.click(); });
    expect(page.error()).toContain("Bob");
    expect(page.error()).toContain("Switch back");
    expect(page.error()).not.toContain("charge");
    expect(page.post).toHaveBeenCalledTimes(1);
    if (reason === "private") expect(page.access).not.toHaveBeenCalled();
    await act(async () => { await page.click(); });
    expect(page.post.mock.calls[1][0].get("x-studio-draft-user-id")).toBe(first.user);
  });
  it(action + " blocks an unreadable summary even when a subsequent read succeeds", async () => {
    const page = await mount(action);
    page.read.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { await page.click(); });
    expect(page.post).not.toHaveBeenCalled();
    expect(page.error()).toContain("Could not update account");
  });
}

for (const action of ["export_panel", "save", "retry"] as const) {
  it.each(["request", "body"])(action + " releases a stalled permission %s and ignores late approval", async phase => {
    const page = await mount(action);
    publish(first);
    page.post.mockResolvedValueOnce(Response.json({ code: "DRAFT_OWNER_MISMATCH", current: second }, { status: 409 }));
    // Deliberately ignore abort to verify that neither a late response nor its body can change the retry owner.
    const pending = Promise.withResolvers<Response>();
    const body = Promise.withResolvers<{ canWrite: boolean }>();
    const response = Response.json({ canWrite: true });
    const readBody = vi.spyOn(response, "json").mockReturnValue(body.promise);
    page.access.mockReturnValueOnce(pending.promise);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => { void page.click(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
      if (phase === "body") {
        await act(async () => { pending.resolve(response); });
        expect(readBody).toHaveBeenCalledOnce();
      }
      expect(page.busy()).toBe(true);
      expect(page.error()).toBeFalsy();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(page.busy()).toBe(false);
      expect(page.error()).toContain("Switch back");
      expect(page.error()).toContain(second.label);
      expect(page.access.mock.calls[0][2]?.aborted).toBe(true);
      await act(async () => { pending.resolve(response); body.resolve({ canWrite: true }); });
      expect(page.results()).toBe(0);
      expect(page.error()).toContain("Switch back");
      expect(page.post).toHaveBeenCalledOnce();
      // The original account is back. Only this explicit click should succeed.
      await act(async () => { await page.click(); });
      expect(page.queued()).toBe(true);
      expect(page.post).toHaveBeenCalledTimes(2);
      expect(page.post.mock.calls[1][0].get("x-studio-draft-user-id")).toBe(first.user);
      expect(page.access).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
}

it("keeps a failed save from starting an export", async () => {
  const page = await mount("header");
  publish(first);
  page.wait.mockRejectedValueOnce(new Error("save failed"));
  await act(async () => { await expect(page.click()).rejects.toThrow("save failed"); });
  expect(page.post).not.toHaveBeenCalled();
});

it("binds a guest once while pending edits drain", async () => {
  const page = await mount("header");
  setCloudAuthHint("guest");
  page.wait.mockImplementationOnce(async () => publish(first));
  await act(async () => { await page.click(); });
  expect(page.post.mock.calls[0][0].get("x-studio-draft-user-id")).toBe("alice");
});

it("distinguishes an uncertain request, a version conflict and a busy renderer", async () => {
  const page = await mount("export_panel");
  publish(first);
  page.post.mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(Response.json({ code: "VERSION_CONFLICT", error: "Version changed", current: second }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ code: "RENDER_BUSY" }, { status: 409 }));
  await act(async () => { await page.click(); });
  expect(page.jobs()[0].status).toBe("unknown");
  await act(async () => { await page.click(); });
  expect(page.jobs()).toContainEqual(expect.objectContaining({ status: "failed", error: "Version changed" }));
  await act(async () => { await page.click(); });
  expect(page.error()).toContain("already in progress");
});

it.each(["same", "account", "workspace", "return"])("recovers a late receipt after a %s account remount without a second POST", async change => {
  const pending = Promise.withResolvers<Response>();
  const post = vi.fn(() => pending.promise);
  let renders: unknown[] = [];
  const history = vi.fn(() => Response.json({ renders }));
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.includes("/account/summary")) return summary();
    if (init?.method === "POST") return post();
    return history();
  });
  const original = mountRenderQueue(useRenderQueue, "shared");
  await act(async () => { void original.api().startRender({ engine: "server" }); });
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  original.unmount();
  if (change === "return") publish(second);
  publish(change === "account" ? second : change === "workspace" ? other : first);
  const replacement = mountRenderQueue(useRenderQueue, "shared");
  cleanup = replacement.unmount;
  await act(async () => {});
  const before = history.mock.calls.length;
  expect(replacement.api().jobs).toEqual([]);
  renders = [{ id: "accepted", filename: "test.mp4", status: "rendering" }];
  await act(async () => { pending.resolve(success()); });
  expect(post).toHaveBeenCalledTimes(1);
  expect(history).toHaveBeenCalledTimes(before + Number(change === "same"));
  expect(replacement.api().jobs.map(job => job.id)).toEqual(change === "same" ? ["accepted"] : []);
});

it.each(["lost", "unreadable", "503", "empty", "gap", "gap-lost", "gap-return"])("keeps an identifiable pending export across remount and %s", async failure => {
  const pending = Promise.withResolvers<Response>();
  const post = vi.fn((_body: string) => pending.promise);
  let history = () => Response.json({ renders: [] });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url.includes("/account/summary")) return summary();
    if (init?.method === "POST") return post(String(init.body));
    return history();
  });
  const original = mountRenderQueue(useRenderQueue, "shared");
  await act(async () => { void original.api().startRender({ engine: "server" }); });
  await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  const { requestId } = JSON.parse(post.mock.calls[0][0]);
  original.unmount();
  publish(first);
  const settle = () => {
    if (failure.endsWith("lost")) pending.reject(new Error("disconnected"));
    else pending.resolve(failure === "unreadable" ? new Response("") : success());
  };
  if (failure.startsWith("gap")) await act(async () => settle());
  if (failure === "gap-return") {
    publish(second);
    publish(first);
  }
  const replacement = mountRenderQueue(useRenderQueue, "shared");
  cleanup = replacement.unmount;
  await act(async () => {});
  if (failure === "gap-return") {
    expect(replacement.api().jobs).toEqual([]);
    expect(post).toHaveBeenCalledTimes(1);
    return;
  }
  if (failure !== "empty") history = () => new Response("", { status: 503 });
  if (!failure.startsWith("gap")) await act(async () => settle());
  expect(replacement.api().jobs).toEqual([expect.objectContaining({ status: "unknown", requestId })]);
  history = () => Response.json({ renders: [{ id: "accepted", filename: "test.mp4", requestId, status: "rendering" }] });
  await act(async () => { await replacement.api().recheckRender(replacement.api().jobs[0].id); });
  expect(replacement.api().jobs.map(job => job.id)).toEqual(["accepted"]);
  expect(post).toHaveBeenCalledTimes(1);
});
