import type { LibraryAsset } from '../../../shared/asset-library';
import type { AssetUploadSummary } from '../i18n/assetUploadMessages';
import { uploadLibraryAsset } from './assetClient';
import { AssetUploadError } from './assetUploadError';
import { getPrivateAccountLeaveEpoch, isCurrentPrivateAccount } from './swrCache';

export function captureUploadOwner(mounted: { current: boolean }) {
  const owner = getPrivateAccountLeaveEpoch();
  return () => mounted.current && isCurrentPrivateAccount(owner);
}

export async function uploadLibraryBatch(files: File[], current: () => boolean, options: {
  assetId?: string;
  parentVersionId?: string;
  image: boolean;
  onUploaded: (asset: LibraryAsset) => void;
}) {
  const summary: AssetUploadSummary = { uploaded: 0, failed: 0, unknown: 0, reasons: new Set() };
  for (const file of files) {
    if (!current()) return;
    try {
      const asset = await uploadLibraryAsset(file, { assetId: options.assetId, parentVersionId: options.parentVersionId });
      if (!current()) return;
      summary.uploaded++;
      options.onUploaded(asset);
    } catch (error) {
      if (error instanceof AssetUploadError && error.outcome === 'rejected') {
        summary.failed++;
        if (error.reason) summary.reasons.add(error.reason);
        if ((error.reason === 'unsupported' || error.reason === 'unreadable') && (
          file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|avif|svg|heic|heif|tiff?|bmp|psd)$/i.test(file.name)
          || options.image
        )) summary.imageFormatHelp = true;
      } else summary.unknown++;
    }
  }
  return summary;
}
