import { assetUploadMessage, parseAssetUploadMessage } from '../../../../../studio/src/i18n/assetUploadMessages.ts';
import type { Translate } from '../../../../../studio/src/i18n/manifest.ts';

export function systemMessage(message: string, t: Translate) {
  const upload = parseAssetUploadMessage(message);
  return upload ? assetUploadMessage(upload, t) : t(message);
}
