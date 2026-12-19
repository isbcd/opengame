import { CheckoutAbandonRecoveryBar } from './CheckoutAbandonRecoveryBar';
import { MonetizationGateModal } from './MonetizationGateModal';

export function MonetizationOverlays({ showRecoveryBar }: { showRecoveryBar: boolean }) {
  return (
    <>
      <MonetizationGateModal />
      {showRecoveryBar && <CheckoutAbandonRecoveryBar />}
    </>
  );
}
