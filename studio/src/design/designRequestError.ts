export function isCancelledRequest(error: unknown) {
  return error instanceof Error && error.name === 'AbortError';
}

export function reportDesignError(
  notify: (message: string, tone: 'error', category: 'feedback') => void,
  error: unknown,
  fallback: string,
) {
  if (isCancelledRequest(error)) return;
  notify(error instanceof Error ? error.message : fallback, 'error', 'feedback');
}
