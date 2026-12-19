import type { SuperAgentChat } from '../../../shared/super-agent';

export function resolveLiveMediaStudioId(
  chat: Pick<SuperAgentChat, 'projectKind' | 'intent'>,
): 'game' | 'motion' | 'design' | 'super_agent' {
  if (chat.projectKind === 'game' || chat.intent === 'game') return 'game';
  if (chat.projectKind === 'motion' || chat.intent === 'video' || chat.intent === 'audio') return 'motion';
  if (
    chat.projectKind === 'design'
    || chat.intent === 'design'
    || chat.intent === 'website'
    || chat.intent === 'slides'
    || chat.intent === 'poster'
    || chat.intent === 'brand'
    || chat.intent === 'image'
  ) {
    return 'design';
  }
  return 'super_agent';
}

export function resolvePickerStudioId(mode: string | null, chat?: Pick<SuperAgentChat, 'projectKind' | 'intent'> | null): ReturnType<typeof resolveLiveMediaStudioId> {
  if (mode === 'game' || mode === 'motion' || mode === 'design') return mode;
  return chat ? resolveLiveMediaStudioId(chat) : 'super_agent';
}
