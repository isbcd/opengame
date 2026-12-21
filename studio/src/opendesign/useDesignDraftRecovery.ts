import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReadRevokedDraft } from '../../../packages/opendesign-studio/src/components/cloud/draftRecovery';
import { superAgentCacheOwner } from '../super-agent/superAgentClient';

export function useDesignDraftRecovery(owner: string) {
  const [draft, setDraft] = useState<{ owner: string; text: string } | null>(null);
  const generation = useRef(0);
  useEffect(() => {
    setDraft(previous => previous?.owner === owner ? previous : null);
  }, [owner]);
  const register = useCallback((read: ReadRevokedDraft) => {
    const original = superAgentCacheOwner();
    const ticket = ++generation.current;
    return () => {
      // Normal document edits, saves and navigation do not transfer content.
      const next = superAgentCacheOwner();
      if (next === original || !original.startsWith('cloud:') || !next.startsWith('cloud:') ||
          original.startsWith('cloud:|') || next.startsWith('cloud:|')) return;
      void read().then(text => {
        if (text && ticket === generation.current && superAgentCacheOwner() === next) {
          setDraft({ owner: next, text });
        }
      }).catch(() => { /* Never expose a draft if the new session cannot be verified. */ });
    };
  }, []);
  const text = draft?.owner === owner ? draft.text : null;
  useEffect(() => {
    if (!text) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [text]);
  return { register, text, dismiss: () => setDraft(null) };
}
