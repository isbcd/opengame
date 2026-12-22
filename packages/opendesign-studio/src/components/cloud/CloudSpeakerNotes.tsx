import { Button } from 'open-design-ui-tabs/button';
import { Textarea } from '../../shims/components';
import { ChevronLeft, ChevronRight, Plus } from '../../shims/lucide-icons';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import type { DesignCloudClient } from '../../providers/design-cloud-client';
import type { DesignCloudProjectController } from '../../providers/design-cloud-controller';
import {
  estimateHtmlSlideCount,
  extractSpeakerNotesFromHtml,
  normalizeSpeakerNotes,
  upsertSpeakerNotesInHtml,
} from '../../runtime/speaker-notes';
import { CloudTooltip } from './CloudTooltip';
import styles from './CloudEditor.module.css';

export type DirtySpeakerNotesMap = Record<number, string>;

interface Props {
  client: DesignCloudClient;
  controller: DesignCloudProjectController;
  projectId: string;
  filePath: string;
  headRevision: string | null;
  versionId?: string;
  historical?: boolean;
  readOnly: boolean;
  slideIndex?: number;
  onSlideIndexChange?: (nextIndex: number) => void;
  dirtyDrafts?: DirtySpeakerNotesMap;
  onDirtyDraftsChange?: (
    updater: DirtySpeakerNotesMap | ((prev: DirtySpeakerNotesMap) => DirtySpeakerNotesMap),
  ) => void;
  onSlideChange?: (slideIndex: number) => void;
}

export function CloudSpeakerNotes({
  client,
  controller,
  projectId,
  filePath,
  headRevision,
  versionId,
  historical = false,
  readOnly,
  slideIndex: controlledSlideIndex,
  onSlideIndexChange,
  dirtyDrafts: controlledDirtyDrafts,
  onDirtyDraftsChange,
  onSlideChange,
}: Props) {
  const { t, locale } = useI18n();
  const isZh = locale === 'zh-CN' || locale === 'zh-TW';
  const [sourceHtml, setSourceHtml] = useState<string | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [slideCount, setSlideCount] = useState(1);
  const [localSlideIndex, setLocalSlideIndex] = useState(0);
  // Retain unsaved edits per slide across slide switches until saved or explicitly discarded.
  const [localDirtyDrafts, setLocalDirtyDrafts] = useState<DirtySpeakerNotesMap>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<'saved' | 'error' | null>(null);

  const slideIndex = controlledSlideIndex ?? localSlideIndex;
  const dirtyDrafts = controlledDirtyDrafts ?? localDirtyDrafts;

  const setSlideIndex = useCallback(
    (next: number) => {
      if (onSlideIndexChange) onSlideIndexChange(next);
      else setLocalSlideIndex(next);
    },
    [onSlideIndexChange],
  );

  const updateDirtyDrafts = useCallback(
    (updater: DirtySpeakerNotesMap | ((prev: DirtySpeakerNotesMap) => DirtySpeakerNotesMap)) => {
      if (onDirtyDraftsChange) onDirtyDraftsChange(updater);
      else setLocalDirtyDrafts(updater);
    },
    [onDirtyDraftsChange],
  );

  const slideIndexRef = useRef(slideIndex);
  slideIndexRef.current = slideIndex;
  const setSlideIndexRef = useRef(setSlideIndex);
  setSlideIndexRef.current = setSlideIndex;
  const dirtyDraftsRef = useRef(dirtyDrafts);
  dirtyDraftsRef.current = dirtyDrafts;
  const onSlideChangeRef = useRef(onSlideChange);
  onSlideChangeRef.current = onSlideChange;
  const isControlledSlideRef = useRef(Boolean(onSlideIndexChange));
  isControlledSlideRef.current = Boolean(onSlideIndexChange);
  const isControlledDraftsRef = useRef(Boolean(onDirtyDraftsChange));
  isControlledDraftsRef.current = Boolean(onDirtyDraftsChange);

  // Reset only when switching project/file or entering/leaving a historical snapshot.
  // Never wipe slide position or unsaved drafts when headRevision/versionId advances on the live file.
  const resetKey = historical ? `${projectId}:${filePath}:hist:${versionId ?? ''}` : `${projectId}:${filePath}`;
  const prevResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    setSlideCount(1);
    if (!isControlledSlideRef.current) setLocalSlideIndex(0);
    if (!isControlledDraftsRef.current) setLocalDirtyDrafts({});
    setStatus(null);
  }, [resetKey]);

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    void client.readProjectFileText(projectId, filePath, { versionId, signal: abort.signal }).then(html => {
      if (abort.signal.aborted) return;
      const estimated = estimateHtmlSlideCount(html);
      const parsed = extractSpeakerNotesFromHtml(html, estimated);
      const dirtyKeys = Object.keys(dirtyDraftsRef.current).map(Number).filter(Number.isFinite);
      const maxDirty = dirtyKeys.length > 0 ? Math.max(...dirtyKeys) + 1 : 0;
      const total = Math.max(estimated, parsed.length, maxDirty, 1);
      setSourceHtml(html);
      setNotes(parsed);
      setSlideCount(prev => Math.max(total, prev));
      const clamped = Math.max(0, Math.min(slideIndexRef.current, total - 1));
      if (clamped !== slideIndexRef.current) setSlideIndexRef.current(clamped);
      setLoading(false);
      if (clamped > 0) onSlideChangeRef.current?.(clamped);
    }).catch(() => {
      if (abort.signal.aborted) return;
      setSourceHtml(null);
      setLoading(false);
      setStatus('error');
    });
    return () => abort.abort();
  }, [client, projectId, filePath, headRevision, versionId]);

  function selectSlide(nextIndex: number) {
    const clamped = Math.max(0, Math.min(nextIndex, slideCount - 1));
    setSlideIndex(clamped);
    setStatus(null);
    onSlideChange?.(clamped);
  }

  function addSlide() {
    const nextCount = slideCount + 1;
    setSlideCount(nextCount);
    setSlideIndex(nextCount - 1);
    setStatus(null);
    onSlideChange?.(nextCount - 1);
  }

  async function save() {
    if (readOnly || saving || sourceHtml === null) return;
    setSaving(true);
    setStatus(null);
    const savedSnapshot: DirtySpeakerNotesMap = { ...dirtyDrafts };
    const activeIndexAtSave = slideIndex;
    try {
      const dirtyIndices = Object.keys(savedSnapshot).map(Number).filter(Number.isFinite);
      const maxIndex = dirtyIndices.length > 0 ? Math.max(...dirtyIndices, activeIndexAtSave) : activeIndexAtSave;
      const next = normalizeSpeakerNotes(notes, Math.max(slideCount, maxIndex + 1));
      while (next.length <= maxIndex) next.push('');
      for (const idx of dirtyIndices) {
        next[idx] = savedSnapshot[idx] ?? '';
      }
      const updatedHtml = upsertSpeakerNotesInHtml(sourceHtml, next);
      await controller.saveSnapshot({
        source: 'manual',
        summary: 'Update speaker notes',
        puts: [{ path: filePath, content: updatedHtml, contentType: 'text/html' }],
      });
      setSourceHtml(updatedHtml);
      setNotes(next);
      updateDirtyDrafts(prev => {
        const remaining: DirtySpeakerNotesMap = {};
        for (const [k, v] of Object.entries(prev)) {
          const idx = Number(k);
          if (!Object.prototype.hasOwnProperty.call(savedSnapshot, idx) || savedSnapshot[idx] !== v) {
            remaining[idx] = v;
          }
        }
        return remaining;
      });
      setStatus('saved');
      onSlideChangeRef.current?.(slideIndexRef.current);
    } catch {
      setStatus('error');
    } finally {
      setSaving(false);
    }
  }

  const currentSaved = notes[slideIndex] ?? '';
  const draft = Object.prototype.hasOwnProperty.call(dirtyDrafts, slideIndex)
    ? dirtyDrafts[slideIndex]!
    : currentSaved;
  const dirtyCount = Object.keys(dirtyDrafts).length;
  const hasChanges = dirtyCount > 0;

  return (
    <div className={styles.visualBody} data-testid="cloud-speaker-notes-panel">
      <div className={styles.visualElHeader}>
        <div className={styles.row}>
          <CloudTooltip label={isZh ? '上一页' : 'Previous slide'}>
            <Button
              size="xs"
              variant="ghost"
              icon={<ChevronLeft size={14} />}
              aria-label={isZh ? '上一页' : 'Previous slide'}
              disabled={slideIndex <= 0}
              onClick={() => selectSlide(slideIndex - 1)}
            />
          </CloudTooltip>
          <span>{t('fileViewer.speakerNotesSlide', { current: slideIndex + 1, total: slideCount })}</span>
          <CloudTooltip label={isZh ? '下一页' : 'Next slide'}>
            <Button
              size="xs"
              variant="ghost"
              icon={<ChevronRight size={14} />}
              aria-label={isZh ? '下一页' : 'Next slide'}
              disabled={slideIndex >= slideCount - 1}
              onClick={() => selectSlide(slideIndex + 1)}
            />
          </CloudTooltip>
        </div>
        {!readOnly && (
          <Button
            size="xs"
            variant="ghost"
            icon={<Plus size={14} />}
            onClick={addSlide}
          >
            +1
          </Button>
        )}
      </div>
      {loading ? (
        <p className={styles.visualEmpty} role="status">{t('common.loading')}</p>
      ) : (
        <>
          <Textarea
            rows={8}
            value={draft}
            readOnly={readOnly}
            disabled={saving}
            placeholder={readOnly ? t('fileViewer.speakerNotesEmpty') : t('fileViewer.speakerNotesPlaceholder')}
            aria-label={t('fileViewer.speakerNotes')}
            onChange={event => {
              const nextValue = event.target.value;
              updateDirtyDrafts(prev => {
                if (nextValue === currentSaved) {
                  if (!Object.prototype.hasOwnProperty.call(prev, slideIndex)) return prev;
                  const copy = { ...prev };
                  delete copy[slideIndex];
                  return copy;
                }
                return { ...prev, [slideIndex]: nextValue };
              });
              if (status === 'saved') setStatus(null);
            }}
          />
          {hasChanges && !readOnly && (
            <span role="status" className={styles.badge} data-testid="cloud-speaker-notes-unsaved">
              {isZh
                ? `未保存草稿（${dirtyCount} 页）`
                : `Unsaved draft (${dirtyCount} ${dirtyCount === 1 ? 'slide' : 'slides'})`}
            </span>
          )}
          {status === 'saved' && <span role="status" className={styles.badge}>{t('fileViewer.speakerNotesSaved')}</span>}
          {status === 'error' && <p role="alert" className={styles.visualError}>{t('fileViewer.speakerNotesSaveFailed')}</p>}
          {!readOnly && (
            <div className={styles.visualFooter}>
              {hasChanges && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => {
                    updateDirtyDrafts({});
                    setStatus(null);
                  }}
                >
                  {isZh ? '放弃草稿' : 'Discard'}
                </Button>
              )}
              <Button
                size="sm"
                variant="primary"
                loading={saving}
                disabled={saving || !hasChanges || sourceHtml === null}
                onClick={() => void save()}
              >
                {t('fileViewer.speakerNotesSave')}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
