import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { closeGuestPrompt, readGuestPrompt, subscribeGuestPrompt } from "./host/account/guestPrompt";
import { useGameHost } from "./host/context";

type Modal = typeof import("./GuestSignInModal").GuestSignInModal;

// Mounting this layer enables the production sign-in dialog. Without it, guests sign in directly.
export function GuestSignInLayer() {
  const host = useGameHost();
  const subscribe = useCallback((listener: () => void) => subscribeGuestPrompt(host, listener), [host]);
  const prompt = useSyncExternalStore(subscribe, () => readGuestPrompt(host));
  const [Modal, setModal] = useState<Modal | null>(null);
  useEffect(() => {
    if (!prompt || Modal) return;
    let live = true;
    import("./GuestSignInModal").then(module => {
      if (live) setModal(() => module.GuestSignInModal);
    }, () => {
      // fail-open: Without the dialog chunk the guest keeps the current page, as production does.
      if (!live) return;
      prompt.cancel();
      closeGuestPrompt(host, prompt.id);
    });
    return () => { live = false; };
  }, [host, prompt, Modal]);
  if (!prompt || !Modal) return null;
  return <Modal key={prompt.id} prompt={prompt} onClose={() => closeGuestPrompt(host, prompt.id)} />;
}
