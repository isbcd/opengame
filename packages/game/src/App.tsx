import type { MountContext, MountHandle } from "@opendesignai/contracts";
import { connectShell } from "@opendesignai/shell-sdk";
import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { GameHome } from "./GameHome";

export async function mount(el: HTMLElement, ctx: MountContext): Promise<MountHandle> {
  const { session } = await connectShell(ctx.bridge);
  const router = createBrowserRouter(
    [{ index: true, element: <GameHome session={session} /> }],
    { basename: ctx.basePath },
  );
  const root = createRoot(el);
  root.render(<RouterProvider router={router} />);

  return {
    unmount() {
      root.unmount();
      router.dispose();
    },
  };
}
