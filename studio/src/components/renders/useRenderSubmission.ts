import { useCallback } from "react";
import { chatHeaders, submissionConflict } from "../../../../shared/chat-submission";
import { useI18n } from "../../i18n/I18n";
import { useGameSubmission } from "../../motion/game/useGameSubmission";
import { getPrivateStorageEpoch, getPrivateSwrIdentity, isCurrentPrivateStorageEpoch } from "../../motion/swrCache";
import { chatConflict } from "../../utils/chatConflict";

export function useRenderSubmission() {
  const capture = useGameSubmission();
  const { t } = useI18n();
  return useCallback((key: string) => {
    const epoch = getPrivateStorageEpoch();
    const cold = getPrivateSwrIdentity() === null;
    const submission = capture(key);
    // Start at the click, even if the first verified scope arrives before the summary or save.
    const current = () => {
      if (!submission || isCurrentPrivateStorageEpoch(epoch)) return true;
      const owner = submission.binding.owner;
      return cold && owner?.workspace && getPrivateSwrIdentity() === owner.user + ":" + owner.workspace
        && isCurrentPrivateStorageEpoch(epoch + 1);
    };
    return {
      current,
      headers: () => chatHeaders(submission),
      unavailable: t("Could not update account"),
      conflict(status: number, body: { code?: unknown; current?: unknown } | null) {
        const account = body && submissionConflict(status, body);
        if (account) return chatConflict({ status, code: body?.code, current: account }, t, submission);
      },
    };
  }, [capture, t]);
}
