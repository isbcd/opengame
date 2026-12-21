import { activeSignupGrant, defaultSignupGrantImageModel } from '../../../shared/signup-grant';
import type { useAccountSummary } from './AccountSettings';
import type { AssetDraft } from './AssetComposer';
import { creationModels } from './creationModels';
import { guestMediaCatalog, withGuestSignupGrantModels } from './guestMediaCatalog';
import { hasIncludedMediaAccess } from './imageMenuModels';
import { useSignupGrantOffer } from './useSignupGrantOffer';

// Keep the scene guide, attachment limits and generation controls on the same model.
export function useCreationModels(
  catalog: Parameters<typeof creationModels>[0],
  draft: AssetDraft,
  destination: Parameters<typeof creationModels>[3],
  account: ReturnType<typeof useAccountSummary>['account'],
  cloudWeb: boolean,
  hostedGuest: boolean,
) {
  const modelId = destination?.model ?? draft.model;
  const grantScene = cloudWeb && destination?.scene.id === 'text-to-image' && destination.studio.id === 'design'
    && draft.modality === 'image' && !draft.target && draft.references.length === 0;
  const grant = grantScene && account?.state === 'signed-in' && !account.billingUnavailable ? account.signupGrantUsage : undefined;
  // Included media uses ordinary authorization even when an earlier signup grant is still active.
  const activeGrant = hasIncludedMediaAccess(catalog?.status.providers) ? undefined : activeSignupGrant(grant);
  const guestOffer = useSignupGrantOffer(Boolean(grantScene && hostedGuest));
  const guestGrantSignup = Boolean(defaultSignupGrantImageModel(guestOffer));
  const showPlusLocks = grant?.enabled && account?.state === 'signed-in' && !account.billingUnavailable
    && account.plan?.toLowerCase() === 'plus';
  const gateway = catalog && (guestGrantSignup || activeGrant || showPlusLocks) ? {
    ...catalog,
    models: guestGrantSignup ? withGuestSignupGrantModels(catalog.models, guestOffer) : [
      ...catalog.models,
      ...guestMediaCatalog.models.filter(model => model.modality === 'image' && !catalog.models.some(live => live.id === model.id)),
    ],
  } : catalog;
  const resolvedModels = creationModels(
    gateway, draft.modality, modelId, destination, draft.references.length, draft.preferredModel, activeGrant, guestOffer,
  );
  return { gateway, resolvedModels, grant, activeGrant, guestOffer, guestGrantSignup };
}
