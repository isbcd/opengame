/**
 * Shared helpers for the internal `opendesign-workflow-summary` sync fence used by Cloud Pilot
 * workflow writeback.
 *
 * Mirrors `shared/super-agent-choice-card.ts`: the harness parses the summary block before turn
 * finalization and strips it from both live streaming snapshots and persisted/rendered chat prose
 * so users never see raw protocol JSON while normal code fences (`json`, `ts`, etc.) stay intact.
 */

export const WORKFLOW_SUMMARY_FENCE = 'opendesign-workflow-summary';

const WORKFLOW_SUMMARY_COMPLETE_FENCE_RE = /(`{3,})[ \t]*opendesign-workflow-summary[ \t]*(?:\r?\n|\s)([\s\S]*?)\1[ \t]*(?=\r?\n|$)/gi;
const WORKFLOW_SUMMARY_OPEN_TAIL_RE = /`{3,}[ \t]*opendesign-workflow-summary(?:[ \t]*(?:\r?\n|\s)[\s\S]*|[ \t]*)$/i;

function normalizeStrippedProse(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

function isWorkflowSummaryTagPrefix(rawTag: string): boolean {
  const lower = rawTag.toLowerCase();
  return lower.length > 0 && WORKFLOW_SUMMARY_FENCE.startsWith(lower);
}

function stripTrailingPartialOpeningFence(text: string, includeBareBackticks: boolean): string {
  const namedMatch = /`{3,}[ \t]*([a-zA-Z0-9_-]+)[ \t]*$/.exec(text);
  if (namedMatch && isWorkflowSummaryTagPrefix(namedMatch[1])) {
    const prefix = text.slice(0, namedMatch.index);
    const priorFences = prefix.match(/(?:^|\r?\n)[ \t]*`{3,}/g)?.length ?? 0;
    if (priorFences % 2 === 0) {
      return prefix;
    }
  }
  if (!includeBareBackticks) return text;
  const bareMatch = /(?:^|\r?\n)[ \t]*`{1,4}[ \t]*$/.exec(text);
  if (bareMatch) {
    const prefix = text.slice(0, bareMatch.index);
    const priorFences = prefix.match(/(?:^|\r?\n)[ \t]*`{3,}/g)?.length ?? 0;
    if (priorFences % 2 === 0) {
      return prefix;
    }
  }
  return text;
}

/**
 * Strips complete, unclosed, and truncated `opendesign-workflow-summary` fenced blocks from finalized or
 * historical assistant messages without touching ordinary markdown code fences.
 */
export function stripWorkflowSummaryFence(text: string): string {
  if (!text || !text.includes('```')) return text;
  const withoutComplete = text.replace(WORKFLOW_SUMMARY_COMPLETE_FENCE_RE, '');
  const withoutTail = withoutComplete.replace(WORKFLOW_SUMMARY_OPEN_TAIL_RE, '');
  const withoutPartial = stripTrailingPartialOpeningFence(withoutTail, false);
  if (withoutPartial === text) return text;
  return normalizeStrippedProse(withoutPartial);
}

/**
 * Strips complete, unclosed, and actively streaming partial `opendesign-workflow-summary` fences
 * (such as trailing ```` ``` ```` or ```` ```opendesign-work ````) so internal sync JSON never flashes in live chat.
 */
export function stripStreamingWorkflowSummaryFence(text: string): string {
  if (!text || !text.includes('`')) return text;
  const withoutComplete = text.replace(WORKFLOW_SUMMARY_COMPLETE_FENCE_RE, '');
  const withoutTail = withoutComplete.replace(WORKFLOW_SUMMARY_OPEN_TAIL_RE, '');
  const withoutPartial = stripTrailingPartialOpeningFence(withoutTail, true);
  if (withoutPartial === text) return text;
  return normalizeStrippedProse(withoutPartial);
}

/** Convenience selector for live streaming vs. finalized display sanitization. */
export function stripWorkflowSummaryForDisplay(text: string, streaming: boolean): string {
  return streaming ? stripStreamingWorkflowSummaryFence(text) : stripWorkflowSummaryFence(text);
}
