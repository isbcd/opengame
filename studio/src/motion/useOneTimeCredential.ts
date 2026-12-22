import { useLayoutEffect, useState, type SetStateAction } from 'react';
import type { CloudAccountSummary } from './cloudAccountTypes';

const resets = new Set<() => void>();
let owner: string | null = null;

export function confirmCredentialAccount(account: CloudAccountSummary) {
  if (account.state !== 'signed-in' && account.state !== 'signed-out') return;
  const next = account.state === 'signed-in' ? account.userId || account.user?.email?.trim().toLowerCase() || undefined : null;
  if (next === undefined || next === owner) return;
  const changed = owner !== null;
  owner = next;
  if (changed) for (const reset of resets) reset();
}

export function useOneTimeCredential<T extends object>() {
  const [panel, setPanel] = useState<{ revision: number; value: T | null }>({ revision: 0, value: null });
  useLayoutEffect(() => {
    const reset = () => setPanel(current => ({ revision: current.revision + 1, value: null }));
    resets.add(reset);
    return () => { resets.delete(reset); };
  }, []);

  // A pending update belongs to the revision that started it.
  const { revision, value } = panel;
  function update(next: SetStateAction<T | null>) {
    setPanel(current => {
      if (current.revision !== revision) return current;
      return { revision, value: typeof next === 'function' ? next(current.value) : next };
    });
  }
  return [value, update] as const;
}
