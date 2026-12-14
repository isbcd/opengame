export function gameFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return init === undefined ? fetch(input) : fetch(input, init);
}
