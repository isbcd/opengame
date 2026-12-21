const BALANCE_CIRCUIT_TTL_MS = 60_000;
const openCircuits = new Map<string, number>();

export function tripMediaBalanceCircuit(workspaceId: string, now = Date.now()): void {
  openCircuits.set(workspaceId, now + BALANCE_CIRCUIT_TTL_MS);
}

export function clearMediaBalanceCircuit(workspaceId: string): void {
  openCircuits.delete(workspaceId);
}

export function isMediaBalanceCircuitOpen(workspaceId: string, now = Date.now()): boolean {
  const expiresAt = openCircuits.get(workspaceId);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    openCircuits.delete(workspaceId);
    return false;
  }
  return true;
}

export const mediaBalanceCircuitTtlMs = BALANCE_CIRCUIT_TTL_MS;
