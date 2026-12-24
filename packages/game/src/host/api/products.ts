import type { SuperAgentResourceAttachment } from '../../../../../shared/super-agent.ts';

/** Standalone Game host does not mount Marketing Studio's browser product library. */
export async function loadProductAttachmentsForComposer(): Promise<SuperAgentResourceAttachment[]> {
  return [];
}
