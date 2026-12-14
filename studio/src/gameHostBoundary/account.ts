import { subscribePrivateAccountChanged } from '../motion/swrCache';

export function subscribeAccountChanged(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  return subscribePrivateAccountChanged(listener);
}

export async function accountGatewayRequest(path: string, method?: string, body?: unknown): Promise<unknown> {
  const { gatewayRequest } = await import('../motion/gatewayClient');
  return gatewayRequest(path, method, body);
}

export async function reportAuthFailure({ status, code }: { status: number; code?: string }): Promise<boolean> {
  const { classifyAuthHttpError, notifyAuthRecovery } = await import('../motion/authRecoveryStore');
  const detail = classifyAuthHttpError(status, { code, errorCode: code });
  if (!detail || typeof window === 'undefined') return false;
  notifyAuthRecovery(detail);
  return true;
}
