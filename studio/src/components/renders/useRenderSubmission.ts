import { useCallback } from "react";
import { chatHeaders, submissionConflict, type ChatOwner } from "../../../../shared/chat-submission";
import { useI18n } from "../../i18n/I18n";
import { useTaskSubmission } from "../../hooks/useTaskSubmission";
import { runWithRequestTimeout } from "../../motion/requestTimeout";
import { getPrivateStorageEpoch, getPrivateSwrIdentity, isCurrentPrivateStorageEpoch } from "../../motion/swrCache";
import { chatConflict } from "../../utils/chatConflict";
import { buildProjectApiPath } from "../../utils/projectRouting";
import { studioApiFetch } from "../../utils/studioApiFetch";

const WRITE_CHECK_TIMEOUT_MS = 5_000;

async function canRetry(projectId: string, account: ChatOwner, jobId?: string) {
  const action = jobId ? "archive&jobId=" + encodeURIComponent(jobId) : "render";
  try {
    const epoch = getPrivateStorageEpoch();
    const headers = await chatHeaders({ binding: { owner: account } });
    const allowed = await runWithRequestTimeout(async signal => {
      const res = await studioApiFetch(buildProjectApiPath(projectId, "/renders?checkWrite=" + action), {
        headers, cache: "no-store", signal,
      });
      return res.ok && (await res.json()).canWrite === true;
    }, WRITE_CHECK_TIMEOUT_MS);
    return allowed && isCurrentPrivateStorageEpoch(epoch);
  } catch {
    console.warn("Could not verify render write access for the current account");
    return false;
  }
}

export function useRenderSubmission(projectId?: string | null, jobId?: string) {
  const capture = useTaskSubmission();
  const { t } = useI18n();
  return useCallback((key: string) => {
    const epoch = getPrivateStorageEpoch();
    const cold = getPrivateSwrIdentity() === null;
    const submission = capture(key);
    // Start at the click, even if the first verified scope arrives before the summary or save.
    const current = () => {
      if (!submission || isCurrentPrivateStorageEpoch(epoch)) return true;
      const owner = submission.binding.owner;
      return cold && !!owner?.workspace && getPrivateSwrIdentity() === owner.user + ":" + owner.workspace
        && isCurrentPrivateStorageEpoch(epoch + 1);
    };
    return {
      current,
      async headers() {
        try {
          const headers = await chatHeaders(submission);
          // After leaving and returning, the server would accept an obsolete click as a new job.
          const owner = submission?.binding.owner;
          const scope = getPrivateSwrIdentity();
          if (!current() && (!scope || (owner && scope === owner.user + ":" + owner.workspace))) return;
          return headers;
        } catch {
          return t("Could not update account");
        }
      },
      async conflict(status: number, body: { code?: unknown; current?: unknown } | null) {
        const account = body && submissionConflict(status, body) as (ChatOwner & { label: string }) | undefined;
        if (!account) return;
        if (body?.code === "DRAFT_OWNER_MISMATCH" && projectId && account.user && account.workspace &&
            account.workspace === submission?.binding.owner?.workspace && await canRetry(projectId, account, jobId)) {
          return chatConflict({ status, code: body.code, current: account }, t, submission);
        }
        return t("You are signed in as {account}. This project or task is still in the original workspace. Switch back to the original account and workspace to continue, or start over.", { account: account.label });
      },
    };
  }, [capture, projectId, jobId, t]);
}
