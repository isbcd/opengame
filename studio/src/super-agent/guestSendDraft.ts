import type { GameCard } from '../../../shared/game-contract';
import type { SuperAgentResourceAttachment } from '../../../shared/super-agent';
import type { ModeComposerOptions } from './ModeComposerControls';
import type { SuperAgentCreationModeId } from './ModeResourceShowcase';

import type { PromptDraft } from './promptDraft';

export type GuestSendDraft = {
  promptLink?: PromptDraft & { owner: string | null };
  text: string;
  example: boolean;
  gameTemplate: GameCard | null;
  attachments?: SuperAgentResourceAttachment[];
  projectStarterId?: string;
  modeId?: SuperAgentCreationModeId | null;
  modeOptions?: ModeComposerOptions;
  appliedMoneyDefaultPortrait?: boolean;
};

// Carry public catalog chips only. Private assets, files and project references stay on their original host.
export function guestAttachments(items?: SuperAgentResourceAttachment[]): SuperAgentResourceAttachment[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap(item => {
    if (!item || typeof item.id !== 'string' || !item.id || typeof item.title !== 'string') return [];
    const { kind, id, title, scenario } = item;
    if (kind !== 'design-template' && kind !== 'motion-template' && kind !== 'design-skill') return [];
    return [{ id, title, kind, scenario: typeof scenario === 'string' ? scenario : undefined }];
  });
}
