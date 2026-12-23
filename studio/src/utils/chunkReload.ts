import { createElement, lazy, type ComponentProps, type ComponentType, type LazyExoticComponent } from 'react';
import { attemptChunkReload, isChunkLoadError, warmModule, type ReloadDeps } from './chunkLoadRecovery';
export { attemptChunkReload, bindVitePreloadErrorReload, isChunkLoadError } from './chunkLoadRecovery';

export function lazyWithChunkReload<T extends ComponentType<any>>(
  importer: () => Promise<{ default: T }>,
  deps?: ReloadDeps,
): LazyExoticComponent<T> {
  return lazy(() =>
    importer().catch((error: unknown) => {
      if (isChunkLoadError(error) && attemptChunkReload(deps)) {
        // Keep Suspense fallback visible while the browser reloads the fresh entry HTML.
        return new Promise<never>(() => {});
      }
      throw error;
    }),
  );
}

export type PreloadableLazyComponent<T extends ComponentType<any>> = ComponentType<ComponentProps<T>> & {
  preload: (onReady?: () => void) => Promise<void>;
};

export function preloadableLazyWithChunkReload<T extends ComponentType<any>>(
  importer: (mode?: 'warm') => Promise<{ default: T }>,
  deps?: ReloadDeps,
): PreloadableLazyComponent<T> {
  let loaded: T | null = null;
  let pending: Promise<{ default: T }> | null = null;

  const load = (mode?: 'warm') => {
    if (loaded) return Promise.resolve({ default: loaded });
    if (!pending) {
      pending = importer(mode)
        .then(mod => {
          loaded = mod.default;
          return mod;
        })
        .catch((error: unknown) => {
          pending = null;
          throw error;
        });
    }
    return pending;
  };

  const Lazy = lazyWithChunkReload(load, deps);

  const Preloadable = ((props: ComponentProps<T>) =>
    loaded
      ? createElement(loaded, props)
      : createElement(Lazy, props)) as PreloadableLazyComponent<T>;
  Preloadable.preload = onReady => warmModule(async () => {
    await load('warm');
    onReady?.();
  });
  return Preloadable;
}
