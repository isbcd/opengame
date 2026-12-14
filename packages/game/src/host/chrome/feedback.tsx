import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { useGameHost } from "../context";

export function WorkingIndicator() {
  return <span className="om-creation-wave" aria-hidden="true"><i /><i /><i /><i /><i /></span>;
}

export function StudioToastLayer({ children }: { children: ReactNode }) {
  const { portalRoot } = useGameHost();
  const stack = portalRoot.querySelector("[data-game-toasts]");
  if (!stack) throw new Error("Missing Game toast stack");
  return createPortal(children, stack);
}
