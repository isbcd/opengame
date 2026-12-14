import { useEffect, useEffectEvent, useRef } from "react";
import { useGameHost } from "../context";
import { useToast } from "../../../../../studio/src/hooks/useToast";
import { StudioToastViewport } from "../../../../../studio/src/components/StudioToastViewport";

export function AgentLaunchDialog({ onClose }: { onClose: () => void }) {
  const { chrome, signal, i18n } = useGameHost();
  const { t } = i18n.useI18n();
  const toast = useToast();
  const request = useRef<Promise<boolean> | null>(null);
  const finish = useEffectEvent((opened: boolean) => {
    if (opened) onClose();
    else toast.showToast(t("Could not load settings"), "error", "feedback", {
      key: "game-settings", label: t("Close"), onClick: onClose,
    });
  });
  useEffect(() => {
    let live = true;
    request.current ??= chrome.openSettings({ section: "local", source: "game" }).then((r) => r.ok);
    const settle = (opened: boolean) => {
      if (live && !signal.aborted) finish(opened);
    };
    void request.current.then(settle, () => settle(false));
    return () => { live = false; };
  }, [chrome, signal]);
  return <StudioToastViewport toasts={toast.toasts} dismissToast={onClose} />;
}
