/** Share in-flight downloads with the route that renders them; a failed warm
 * must not poison a subsequent navigation. No static React or shell imports. */
export function cachedPageImport<T>(importer: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  const load = () => pending ??= importer().catch(error => {
    // Vite records CSS as seen before loading it. Keep this rejection until
    // explicit navigation so a second hover cannot cache an unstyled page.
    if (!styleUrl(error)) pending = undefined;
    throw error;
  });
  return Object.assign(load, {
    open: () => load().catch(async error => {
      const url = styleUrl(error);
      if (!url) throw error;
      await import('./retryPageStyle').then(module => module.retryPageStyle(url));
      return pending = importer();
    }),
  });
}

function styleUrl(error: unknown) {
  return error instanceof Error && /^Unable to preload CSS for (.+)$/.exec(error.message)?.[1];
}

export const loadExplorePage = cachedPageImport(() =>
  import('../motion/ExploreStudios').then(module => ({ default: module.ExploreStudios })),
);

export const loadSuperAgentPage = cachedPageImport(() =>
  import('../super-agent/SuperAgentWorkspace').then(module => ({ default: module.SuperAgentWorkspace })),
);
