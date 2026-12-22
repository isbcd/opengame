import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { PoolItem, PoolRef } from '../../../shared/scenario-runs';
import { assetUploadMessage, recordAssetUploadFailure, type AssetUploadSummary } from '../i18n/assetUploadMessages';
import { useI18n } from '../i18n/I18n';
import { getPrivateStorageEpoch, isCurrentPrivateStorageEpoch, subscribePrivateStorageInvalidation } from '../motion/swrCache';
import { uploadLibraryAsset } from '../motion/assetClient';
import type { AssetPoolPanelProps } from './AssetPoolPanel';
import { isScenarioConflictError } from './steps/stepUtils';

const MAX_POOL_ADD_BATCH = 50;

export function usePoolUploads(onAddItems: AssetPoolPanelProps['onAddItems'], toast: AssetPoolPanelProps['toast']) {
  const { t } = useI18n();
  const [uploading, setUploading] = useState(false);
  const lifetime = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const unsubscribe = subscribePrivateStorageInvalidation(leaving => {
      if (leaving) controller.abort();
    });
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, []);

  const addItemsBatched = useCallback(
    async (
      entries: {
        ref: PoolRef;
        label?: string;
        tags?: string[];
        stepId?: string | null;
        source: PoolItem['source'];
      }[],
    ): Promise<string[]> => {
      const epoch = getPrivateStorageEpoch();
      const signal = lifetime.current!.signal;
      const ids: string[] = [];
      for (let i = 0; i < entries.length; i += MAX_POOL_ADD_BATCH) {
        if (signal.aborted || !isCurrentPrivateStorageEpoch(epoch)) return [];
        const chunk = entries.slice(i, i + MAX_POOL_ADD_BATCH);
        const added = await onAddItems(chunk);
        ids.push(...added);
      }
      return ids;
    },
    [onAddItems],
  );

  const uploadFilesToPool = async (files: File[]) => {
    if (uploading || files.length === 0) return;

    const epoch = getPrivateStorageEpoch();
    const signal = lifetime.current!.signal;
    const current = () => !signal.aborted && isCurrentPrivateStorageEpoch(epoch);
    setUploading(true);
    try {
      const toAdd: { ref: PoolRef; label: string; stepId: null; source: 'upload' }[] = [];
      const summary: AssetUploadSummary = { uploaded: 0, failed: 0, unknown: 0, reasons: new Set() };

      for (const file of files) {
        if (!current()) return;
        try {
          const uploaded = await uploadLibraryAsset(file, { signal });
          toAdd.push({
            ref: {
              type: 'asset',
              assetId: uploaded.id,
              versionId: uploaded.currentVersionId,
            },
            label: uploaded.name || file.name,
            stepId: null,
            source: 'upload',
          });
        } catch (error) {
          recordAssetUploadFailure(summary, file, error);
        }
      }

      if (!current()) return;
      if (toAdd.length > 0) {
        await addItemsBatched(toAdd);
        if (!current()) return;
        summary.uploaded = toAdd.length;
      }
      if (summary.failed || summary.unknown) {
        toast.showToast(assetUploadMessage(summary), 'error', 'feedback');
      } else {
        toast.showToast(
          t('Added {count} file(s) to assets', { count: toAdd.length }),
          'info',
          'feedback',
        );
      }
    } catch (err) {
      if (!lifetime.current?.signal.aborted && !isScenarioConflictError(err)) {
        toast.showToast(
          err instanceof Error ? err.message : t('Could not add uploaded files'),
          'error',
          'feedback',
        );
      }
    } finally {
      setUploading(false);
    }
  };

  return { lifetime, uploading, addItemsBatched, uploadFilesToPool };
}
