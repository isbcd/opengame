import type { LexicalComposerContextWithEditor } from '@lexical/react/LexicalComposerContext';
import { createEmptyHistoryState } from '@lexical/react/LexicalHistoryPlugin';
import { createContext, useEffect, useEffectEvent } from 'react';

/** One mount's editor, retained while the full conversation surface loads. */
export function createComposerHandoff() {
  return {
    editor: null as LexicalComposerContextWithEditor | null,
    history: createEmptyHistoryState(),
    submit: null as string | null,
    attach: false,
    files: [] as File[],
    consumed: false,
  };
}

export const ComposerHandoff = createContext<ReturnType<typeof createComposerHandoff> | null>(null);

export function useComposerHandoff(
  handoff: ReturnType<typeof createComposerHandoff> | null,
  { active, text, game, uploadReady, submitReady, openAttachments, upload, submit }: {
    active: boolean;
    text: string;
    game: boolean;
    uploadReady: boolean;
    submitReady: boolean;
    openAttachments: () => void;
    upload: (files: File[]) => Promise<void>;
    submit: () => Promise<void>;
  },
) {
  const attach = useEffectEvent(openAttachments);
  const sendFiles = useEffectEvent(upload);
  const send = useEffectEvent(submit);
  useEffect(() => {
    if (!handoff || handoff.consumed) return;
    if (!active) {
      handoff.consumed = true;
      return;
    }
    if (handoff.attach) {
      handoff.attach = false;
      attach();
    }
    if (handoff.files.length && uploadReady) void sendFiles(handoff.files.splice(0));
    if (handoff.submit !== null && handoff.submit === text && game && submitReady) {
      handoff.consumed = true;
      void send();
    } else if (handoff.submit === null && !handoff.files.length) {
      handoff.consumed = true;
    }
  }, [active, game, handoff, submitReady, text, uploadReady]);
}
