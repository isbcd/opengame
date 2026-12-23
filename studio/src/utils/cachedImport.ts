/** Share in-flight downloads with the route that renders them; a failed warm
 * must not poison a subsequent navigation. No static React or shell imports. */
export function cachedImport<T>(importer: (mode?: 'warm') => Promise<T>) {
  let pending: Promise<T> | undefined;
  const load = (mode?: 'warm') => pending ??= importer(mode).catch(error => {
    // Vite records CSS as seen before loading it. Keep this rejection until
    // explicit navigation so a second hover cannot cache an unstyled page.
    if (!error?.styleBatch) pending = undefined;
    throw error;
  });
  return Object.assign(load, {
    open: () => load().catch(async error => {
      const batch = error?.styleBatch;
      if (!batch) throw error;
      await import('../router/retryPageStyle').then(module => module.retryPageStyle(batch));
      return pending = importer();
    }),
  });
}
