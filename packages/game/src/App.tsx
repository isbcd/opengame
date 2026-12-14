import type { MountContext, MountHandle } from "@opendesignai/contracts";
import { connectShell } from "@opendesignai/shell-sdk";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, Link } from "react-router";
import { RouterProvider } from "react-router/dom";
import { GameHome } from "./GameHome";

export async function mount(el: HTMLElement, ctx: MountContext): Promise<MountHandle> {
  const { session } = await connectShell(ctx.bridge);
  const router = createBrowserRouter(
    [
      { index: true, element: <GameHome session={session} /> },
      {
        path: "*",
        element: (
          <main>
            <h1>Game page not found</h1>
            <Link to="/">Back to Game Studio</Link>
          </main>
        ),
      },
    ],
    { basename: ctx.basePath },
  );
  let root: ReturnType<typeof createRoot> | undefined;

  let unmounted = false;
  function unmount() {
    if (unmounted) return;
    unmounted = true;
    try {
      root?.unmount();
    } finally {
      router.dispose();
    }
  }

  try {
    root = createRoot(el);
    root.render(<RouterProvider router={router} />);
  } catch (error) {
    try {
      unmount();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Game mount and cleanup failed");
    }
    throw error;
  }

  return { unmount };
}
