import { useEffect, useState } from 'react';
import { parseSignupGrantOffer, type SignupGrantOffer } from '../../../shared/signup-grant';
import { gatewayRequest } from './gatewayClient';

let pendingOffer: Promise<SignupGrantOffer | undefined> | undefined;
let subscribers = 0;

export function useSignupGrantOffer(enabled: boolean) {
  const [offer, setOffer] = useState<SignupGrantOffer>();
  useEffect(() => {
    if (!enabled) return;
    subscribers++;
    let current = true;
    const load = () => {
      pendingOffer ??= gatewayRequest<unknown>('account/signup-grant-usage', 'GET', undefined, { suppressAuthRecovery: true })
        .then(parseSignupGrantOffer, () => undefined);
      const request = pendingOffer;
      void request.then(value => {
        if (pendingOffer === request) pendingOffer = undefined;
        if (current) setOffer(value);
      });
    };
    load();
    const timer = window.setInterval(load, 60_000);
    return () => {
      if (--subscribers === 0) pendingOffer = undefined;
      current = false;
      window.clearInterval(timer);
    };
  }, [enabled]);
  return enabled ? offer : undefined;
}
