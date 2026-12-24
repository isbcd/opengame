import "../../design-system/loading.css";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { StudioToastViewport } from "../../../studio/src/components/StudioToastViewport";
import { useToast } from "../../../studio/src/hooks/useToast";
import { normalizeHookId } from "../../../tracking/v2/contract.ts";
import type { ActiveGuestPrompt } from "./host/account/guestPrompt";
import { useI18n } from "./host/i18n";
import { send } from "./host/tracking/reporting";
import { getV2ActivePageContext, trackV2ElementClicked } from "./host/tracking/trackingV2";

const failure = "Sign-in failed. Please try again or choose another sign-in method.";

/**
 * Retired the full-screen EntitlementPromoView marketing modal:
 * starts shell sign-in directly on open and only renders the scoped full-page
 * loading overlay while redirecting.
 */
export function GuestSignInModal({ prompt, onClose }: { prompt: ActiveGuestPrompt; onClose: () => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const [redirecting, setRedirecting] = useState(false);
  const mounted = useRef(true);
  const started = useRef(false);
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
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setRedirecting(false);
    };
    addEventListener("pageshow", restore);
    return () => {
      mounted.current = false;
      attempt.current?.abort();
      removeEventListener("pageshow", restore);
    };
  }, []);

  useLayoutEffect(() => {
    if (started.current) return;
    started.current = true;
    send("ui_click", { page_name: "studio", area: "entitlement_modal", element: "sign_in", hook_id: hookId, entry_id: entryId, ...fields });
    trackV2ElementClicked({ ...v2, element: "sign_in" }, studio);
    attempt.current?.abort();
    const controller = new AbortController();
    attempt.current = controller;
    cancellation.current = null;
    const current = () => mounted.current && attempt.current === controller && !controller.signal.aborted;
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
      if (outcome === "failed") toast.showToast(t(failure), "error");
      prompt.cancel();
      onClose();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <StudioToastViewport toasts={toast.toasts} dismissToast={toast.dismissToast} />
      {redirecting && (
        <div className="motion-loading" data-full-page data-fixed role="status" aria-live="polite">
          <span className="motion-loading-mark" role="progressbar" aria-label={t("Continuing to sign in…")} />
          <span className="motion-loading-label">{t("Continuing to sign in…")}</span>
          <button
            type="button"
            className="om-button"
            onClick={async () => {
              const controller = attempt.current;
              attempt.current = null;
              controller?.abort();
              await cancellation.current?.();
              cancellation.current = null;
              setRedirecting(false);
              prompt.cancel();
              onClose();
            }}
          >
            {t("Cancel")}
          </button>
        </div>
      )}
    </>
  );
}
