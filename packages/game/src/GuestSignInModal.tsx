import "../../design-system/loading.css";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { EntitlementPromoView, type EntitlementPromoDismissMethod } from "../../../studio/src/motion/EntitlementPromoView";
import { StudioToastViewport } from "../../../studio/src/components/StudioToastViewport";
import { useToast } from "../../../studio/src/hooks/useToast";
import { normalizeHookId } from "../../../tracking/v2/contract.ts";
import type { ActiveGuestPrompt } from "./host/account/guestPrompt";
import { promoMedia } from "./host/account/promoMedia";
import { useI18n } from "./host/i18n";
import { send } from "./host/tracking/reporting";
import { getV2ActivePageContext, trackV2ElementClicked, trackV2ElementViewed } from "./host/tracking/trackingV2";

const failure = "Sign-in failed. Please try again or choose another sign-in method.";

// The production guest dialog (EntitlementPromoModal). Sign-in runs through the shell.
export function GuestSignInModal({ prompt, onClose }: { prompt: ActiveGuestPrompt; onClose: () => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [redirecting, setRedirecting] = useState(false);
  const mounted = useRef(true);
  const attempt = useRef<AbortController | null>(null);
  const cancellation = useRef<(() => Promise<void>) | null>(null);
  const { hookId, entryId, attribution } = prompt;
  const fields = {
    ...(attribution?.gateReason && { gate_reason: attribution.gateReason }),
    ...(attribution?.modality && { modality: attribution.modality }),
  };
  const page = getV2ActivePageContext();
  const v2 = {
    page: page?.page ?? "studio",
    ...(page?.scene ? { scene: page.scene } : {}),
    area: "entitlement_gate",
    hook_id: normalizeHookId(hookId),
    entry_id: entryId,
  } as const;
  const studio = { studio: attribution?.studioId ?? "game" };

  useEffect(() => {
    mounted.current = true;
    send("surface_view", { page_name: "studio", area: "entitlement_modal", element: "modal", hook_id: hookId, entry_id: entryId, ...fields });
    trackV2ElementViewed({ ...v2, element: "gate" }, { ...studio, viewKey: "entitlement_promo_modal:" + entryId });
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setRedirecting(false);
      setBusy(false);
    };
    addEventListener("pageshow", restore);
    return () => {
      mounted.current = false;
      attempt.current?.abort();
      removeEventListener("pageshow", restore);
    };
    // Report the exposure once per dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dismiss = (method: EntitlementPromoDismissMethod = "close_button") => {
    send("ui_click", { page_name: "studio", area: "entitlement_modal", element: "close_detail", hook_id: hookId, entry_id: entryId, ...fields });
    trackV2ElementClicked({ ...v2, element: "dismiss", option_value: method }, studio);
    attempt.current?.abort();
    attempt.current = null;
    prompt.cancel();
    onClose();
  };

  const signIn = () => {
    if (busy) return;
    setBusy(true);
    send("ui_click", { page_name: "studio", area: "entitlement_modal", element: "sign_in", hook_id: hookId, entry_id: entryId, ...fields });
    trackV2ElementClicked({ ...v2, element: "sign_in" }, studio);
    attempt.current?.abort();
    const controller = new AbortController();
    attempt.current = controller;
    cancellation.current = null;
    const current = () => mounted.current && attempt.current === controller && !controller.signal.aborted;
    // Call synchronously: a sign-in window needs this click's user gesture.
    void prompt.start({
      signal: controller.signal,
      redirecting: cancelled => {
        if (!current()) return;
        cancellation.current = cancelled;
        flushSync(() => setRedirecting(true));
      },
    }).catch(() => "failed" as const).then(outcome => {
      if (!current()) return;
      if (outcome === "redirect") return;
      attempt.current = null;
      if (outcome === "success") {
        onClose();
        return;
      }
      setRedirecting(false);
      setBusy(false);
      if (outcome === "failed") toast.showToast(t(failure), "error");
    });
  };

  return (
    <>
      <StudioToastViewport toasts={toast.toasts} dismissToast={toast.dismissToast} />
      <EntitlementPromoView
        open
        isGuest
        draftPreserved={prompt.draftPreserved === true}
        blackFridayActive={false}
        busy={busy}
        redirecting={redirecting}
        media={promoMedia}
        onPrimary={signIn}
        onDismiss={dismiss}
        onCancelRedirect={async () => {
          const controller = attempt.current;
          if (!controller || controller.signal.aborted) return;
          controller.abort();
          await cancellation.current?.();
          if (!mounted.current || attempt.current !== controller) return;
          attempt.current = null;
          setRedirecting(false);
          setBusy(false);
        }}
      />
    </>
  );
}
