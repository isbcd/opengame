import { lazy, type ComponentType } from "react";

// An import error belongs to the mounted route's error boundary. Reloading
// the whole document would interrupt every other product in the shell.
export const lazyWithChunkReload = lazy;

export function preloadableLazyWithChunkReload<T extends ComponentType<any>>(importer: () => Promise<{ default: T }>) {
  let pending: ReturnType<typeof importer> | undefined;
  const preload = () => pending ??= importer().catch((error) => {
    pending = undefined;
    throw error;
  });
  return Object.assign(lazy(preload), { preload });
}
