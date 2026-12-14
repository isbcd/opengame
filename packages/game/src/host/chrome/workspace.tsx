import { createContext, useContext } from "react";
import { IconButton } from "open-design-ui/icon-button";
import { useI18n } from "../../../../../studio/src/i18n/I18n";
import { RemixIcon } from "../../../../../studio/src/icons/RemixIcons";
import type { WorkspaceChrome } from "../../../../../studio/src/motion/WorkspaceChromeContext";

type GameChrome = Pick<WorkspaceChrome, "openAccountSettings" | "openSubscriptionSettings">;
const Context = createContext<GameChrome | null>(null);
export const GameChromeProvider = Context.Provider;

export function useOptionalWorkspaceChrome() {
  return useContext(Context);
}

export function WorkspaceBack({ fallback }: { fallback: () => void }) {
  const { t } = useI18n();
  return (
    <IconButton type="button" className="om-studio-back" size="lg" onClick={fallback}
      aria-label={t("Back")} title={t("Back")} icon={<RemixIcon name="arrow-left-line" size={16} />} />
  );
}
