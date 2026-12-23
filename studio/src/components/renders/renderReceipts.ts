import { subscribePrivateStorageInvalidation } from "../../motion/swrCache";
import type { RenderJob } from "./useRenderQueue";

type Receipt = { projectId: string; id: string; requestId: string; createdAt: number; current: () => boolean };
type Listener = (receipt: Receipt, initial: boolean) => void;
const listeners = new Map<Listener, string>();
const waiting = new Map<string, Receipt>();

subscribePrivateStorageInvalidation(() => {
  for (const [key, receipt] of waiting) if (!receipt.current()) waiting.delete(key);
});

// The first verified account can replace the editor while a POST is in flight.
// Keep only identifiers if the response lands between unmount and the next history read.
export function publishRenderReceipt(projectId: string, job: RenderJob, current: Receipt["current"]) {
  const { id, requestId, createdAt } = job;
  if (!requestId || !current()) return;
  const receipt = { projectId, id, requestId, createdAt, current };
  let delivered = false;
  for (const [listener, project] of listeners) {
    if (project !== projectId) continue;
    listener(receipt, false);
    delivered = true;
  }
  if (!delivered) waiting.set(requestId, receipt);
}

export function subscribeRenderReceipts(projectId: string, listener: Listener) {
  listeners.set(listener, projectId);
  for (const [key, receipt] of waiting) {
    if (receipt.projectId !== projectId) continue;
    waiting.delete(key);
    if (receipt.current()) listener(receipt, true);
  }
  return () => { listeners.delete(listener); };
}
