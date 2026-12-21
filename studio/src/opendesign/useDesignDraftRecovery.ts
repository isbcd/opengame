import { useCallback, useEffect, useState } from 'react';
import type { ReadRevokedDraft } from '../../../packages/opendesign-studio/src/components/cloud/draftRecovery';
import { superAgentCacheOwner } from '../super-agent/superAgentClient';

// Cross-tab scope and account notifications advance the cache epoch separately.
// Keep the verification request scoped to one account and workspace, but never
// accept its result across epochs without checking the session again.
function cloudScope(owner: string) {
  const end = owner.lastIndexOf('|');
  return owner.startsWith('cloud:') && end > 'cloud:'.length ? owner.slice(0, end) : null;
}

export function useDesignDraftRecovery(owner: string) {
  const [pending, setPending] = useState<{ scope: string; read: ReadRevokedDraft } | null>(null);
  const [draft, setDraft] = useState<{ owner: string; text: string } | null>(null);
  const dismiss = useCallback(() => {
    setPending(null);
    setDraft(null);
  }, []);
  const register = useCallback((read: ReadRevokedDraft) => {
    const original = superAgentCacheOwner();
    return () => {
      const next = superAgentCacheOwner();
      const scope = cloudScope(next);
      if (next === original || !cloudScope(original) || !scope) return;
      setPending({ scope, read });
    };
  }, []);
  useEffect(() => {
    if (!pending) return;
    if (pending.scope !== cloudScope(owner)) {
      dismiss();
      return;
    }
    let cancelled = false;
    void pending.read().catch(() => null).then(text => {
      if (cancelled || superAgentCacheOwner() !== owner) return;
      if (text) setDraft({ owner, text });
      else dismiss();
    });
    return () => { cancelled = true; };
  }, [owner, pending, dismiss]);

  const text = draft?.owner === owner ? draft.text : null;
  useEffect(() => {
    if (!pending) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [pending]);
  return { register, text, dismiss };
}
