export function gameFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return init === undefined ? fetch(input) : fetch(input, init);
}

export function getGameFetch(): typeof fetch | undefined {
  return globalThis.fetch;
}

export function gameResourceUrl(url: string): string {
  return url;
}

export function openGameEventSource(url: string): EventSource {
  return new EventSource(url);
}

export function onGameApiDispose(_cleanup: () => void, _mountOnly = false): () => void {
  return () => {};
}
