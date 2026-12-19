import { Button } from 'open-design-ui-tabs/button';
import { Textarea } from '../../shims/components';
import { ChevronLeft, ChevronRight, Plus } from '../../shims/lucide-icons';
import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import type { DesignCloudClient } from '../../providers/design-cloud-client';
import type { DesignCloudProjectController } from '../../providers/design-cloud-controller';
import {
  estimateHtmlSlideCount,
  extractSpeakerNotesFromHtml,
  normalizeSpeakerNotes,
  upsertSpeakerNotesInHtml,
} from '../../runtime/speaker-notes';
import styles from './CloudEditor.module.css';

interface Props {
  client: DesignCloudClient;
  controller: DesignCloudProjectController;
  projectId: string;
  filePath: string;
  headRevision: string | null;
  versionId?: string;
  readOnly: boolean;
  onSlideChange?: (slideIndex: number) => void;
}

export function CloudSpeakerNotes({
  client,
  controller,
  projectId,
  filePath,
  headRevision,
  versionId,
  readOnly,
  onSlideChange,
}: Props) {
  const { t, locale } = useI18n();
  const isZh = locale === 'zh-CN' || locale === 'zh-TW';
  const [sourceHtml, setSourceHtml] = useState<string | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [slideCount, setSlideCount] = useState(1);
  const [slideIndex, setSlideIndex] = useState(0);
  // Retain unsaved edits per slide across slide switches until saved or the file changes.
  const [dirtyDrafts, setDirtyDrafts] = useState<Record<number, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<'saved' | 'error' | null>(null);

  useEffect(() => {
    setSlideCount(1);
    setSlideIndex(0);
    setDirtyDrafts({});
  }, [projectId, filePath, versionId]);

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setStatus(null);
    void client.readProjectFileText(projectId, filePath, { versionId, signal: abort.signal }).then(html => {
      if (abort.signal.aborted) return;
      const estimated = estimateHtmlSlideCount(html);
      const parsed = extractSpeakerNotesFromHtml(html, estimated);
      const total = Math.max(estimated, parsed.length, 1);
      setSourceHtml(html);
      setNotes(parsed);
      setSlideCount(prev => Math.max(total, prev));
      setSlideIndex(prev => Math.min(prev, Math.max(total, 1) - 1));
      setLoading(false);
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
    try {
      const dirtyIndices = Object.keys(dirtyDrafts).map(Number).filter(Number.isFinite);
      const maxIndex = dirtyIndices.length > 0 ? Math.max(...dirtyIndices, slideIndex) : slideIndex;
      const next = normalizeSpeakerNotes(notes, Math.max(slideCount, maxIndex + 1));
      while (next.length <= maxIndex) next.push('');
      for (const idx of dirtyIndices) {
        next[idx] = dirtyDrafts[idx] ?? '';
      }
      const updatedHtml = upsertSpeakerNotesInHtml(sourceHtml, next);
      await controller.saveSnapshot({
        source: 'manual',
        summary: 'Update speaker notes',
        puts: [{ path: filePath, content: updatedHtml, contentType: 'text/html' }],
      });
      setSourceHtml(updatedHtml);
      setNotes(next);
      setDirtyDrafts({});
      setStatus('saved');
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
  const hasChanges = Object.keys(dirtyDrafts).length > 0;

  return (
    <div className={styles.visualBody} data-testid="cloud-speaker-notes-panel">
      <div className={styles.visualElHeader}>
        <div className={styles.row}>
          <Button
            size="xs"
            variant="ghost"
            icon={<ChevronLeft size={14} />}
            aria-label={isZh ? '上一页' : 'Previous slide'}
            disabled={slideIndex <= 0}
            onClick={() => selectSlide(slideIndex - 1)}
          />
          <span>{t('fileViewer.speakerNotesSlide', { current: slideIndex + 1, total: slideCount })}</span>
          <Button
            size="xs"
            variant="ghost"
            icon={<ChevronRight size={14} />}
            aria-label={isZh ? '下一页' : 'Next slide'}
            disabled={slideIndex >= slideCount - 1}
            onClick={() => selectSlide(slideIndex + 1)}
          />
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
              setDirtyDrafts(prev => {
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
          {status === 'saved' && <span role="status" className={styles.badge}>{t('fileViewer.speakerNotesSaved')}</span>}
          {status === 'error' && <p role="alert" className={styles.visualError}>{t('fileViewer.speakerNotesSaveFailed')}</p>}
          {!readOnly && (
            <div className={styles.visualFooter}>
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
