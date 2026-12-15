import type { GameHost } from '../types.ts';

// Serialize updates so a slow activation cannot overwrite a later clear.
export function activeGameProject({ projects, account, signal }: Pick<GameHost, 'projects' | 'account' | 'signal'>) {
  let pending = Promise.resolve();
  let active: string | null = null;
  function select(id: string | null) {
    if (!projects || id === active || signal.aborted) return;
    active = id;
    pending = pending.then(async () => {
      if (signal.aborted || active !== id) return;
      try {
        const result = await projects.setActive({ project: id ? { id } : null });
        if (!result.ok && id === active) active = null;
      } catch {
        // Frame metadata is optional. The project stays open in Game.
        if (id === active) active = null;
      }
    });
  }
  const clear = () => select(null);
  const off = account.subscribe(clear);
  signal.addEventListener('abort', off, { once: true });
  return { select, async dispose() { off(); clear(); await pending; } };
}
