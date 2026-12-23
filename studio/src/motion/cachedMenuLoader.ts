export function cachedMenuLoader<T>(importer: () => Promise<{ default: T }>) {
  let pending: Promise<{ default: T }> | null = null;
  return () => {
    if (!pending) {
      pending = importer().catch(error => {
        pending = null;
        throw error;
      });
    }
    return pending;
  };
}
