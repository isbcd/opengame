import type { MotionSelectionSnapshot } from "../../../../../studio/src/motion/superAgentMotionBridge";

export function formatTimeShort(seconds: number): string {
  return (Number.isFinite(seconds) && seconds >= 0 ? seconds : 0).toFixed(1) + "s";
}

export function hasRichMotionSelection(snapshot: MotionSelectionSnapshot | null): boolean {
  return Boolean(snapshot && (snapshot.domSelection || snapshot.timelineClips.length ||
    snapshot.groupSelections.length || snapshot.rangeSelection || snapshot.keyframeCount));
}

export function formatMotionSelectionLabel(snapshot: MotionSelectionSnapshot | null) {
  if (!snapshot) return "Attach selection";
  const label = snapshot.domSelection?.label || snapshot.domSelection?.selector || snapshot.timelineClips[0]?.label;
  return [label, formatTimeShort(snapshot.currentTime)].filter(Boolean).join(" · ");
}
