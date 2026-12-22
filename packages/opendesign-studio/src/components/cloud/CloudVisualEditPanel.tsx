import { Input, Textarea } from '../../shims/components';
import { Button } from 'open-design-ui-tabs/button';
import {
  RiAlignCenter, RiAlignLeft, RiAlignRight, RiArrowGoBackLine, RiArrowGoForwardLine,
  RiCloseLine, RiDeleteBinLine, RiDraggable, RiUploadLine,
} from 'open-design-ui-tabs/icons';
import { Slider } from 'open-design-ui-tabs/slider';
import { useEffect, useId, useRef, useState } from 'react';
import {
  isCssPropertyValueAccepted,
  sanitizeVisualHref,
  sanitizeVisualImageSrc,
  type CloudVisualPatch,
  type CloudVisualSelectedElement,
  type CloudVisualStyleProp,
} from '../../edit-mode/cloud-visual-engine';
import { useI18n } from '../../i18n';
import { CloudToolbarButton, useCloudToolbar } from './CloudToolbarButton';
import { VisualSpacingField } from './VisualSpacingField';
import { useVisualPanelPosition } from './useVisualPanelPosition';
import { getCloudVisualEditCopy } from './visual-edit-copy';
import styles from './CloudEditor.module.css';

export interface CloudVisualApplyOptions {
  coalesceKey?: string;
  target?: { selector: string; elementId?: string };
}

export interface CloudVisualEditPanelProps {
  selected: CloudVisualSelectedElement | null;
  syncVersion: number;
  writable: boolean;
  dirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
  saving: boolean;
  conflict: boolean;
  busy: boolean;
  agentBusy?: boolean;
  onPreviewColor?: (patch: Pick<CloudVisualPatch, 'color' | 'backgroundColor'>) => void;
  onApplyPatch: (patch: CloudVisualPatch, options?: CloudVisualApplyOptions) => void;
  onUploadImage: (file: File) => Promise<string | null>;
  onUndo: () => void;
  onRedo: () => void;
  onSave: (overwrite?: boolean) => void;
  onDiscard: () => void;
  onClose: () => void;
  children?: React.ReactNode;
}

type EditableCssDraftProp =
  | 'color'
  | 'backgroundColor'
  | 'fontSize'
  | 'lineHeight'
  | 'borderRadius';

type StyleDraftMap = Record<EditableCssDraftProp, string>;

function buildStyleDrafts(el: CloudVisualSelectedElement | null): StyleDraftMap {
  if (!el) {
    return {
      color: '',
      backgroundColor: '',
      fontSize: '',
      lineHeight: '',
      borderRadius: '',
    };
  }
  return {
    color: el.styles.color,
    backgroundColor: el.styles.backgroundColor,
    fontSize: el.styles.fontSize,
    lineHeight: el.styles.lineHeight,
    borderRadius: el.styles.borderRadius,
  };
}

function opacityPercent(raw = '') {
  const value = raw.trim();
  const percent = value.endsWith('%') ? Number(value.slice(0, -1)) : Number(value || '1') * 100;
  return Number.isFinite(percent) ? Number(Math.min(100, Math.max(0, percent)).toFixed(2)) : 100;
}

export function CloudVisualEditPanel({
  selected,
  syncVersion,
  writable,
  dirty,
  canUndo,
  canRedo,
  saving,
  conflict,
  busy,
  agentBusy = false,
  onPreviewColor,
  onApplyPatch,
  onUploadImage,
  onUndo,
  onRedo,
  onSave,
  onDiscard,
  onClose,
  children,
}: CloudVisualEditPanelProps) {
  const { locale, t } = useI18n();
  const { panelRef, scrollRef, handleProps } = useVisualPanelPosition(selected);
  const copy = getCloudVisualEditCopy(locale);
  const idPrefix = useId();
  const imgSrcId = `${idPrefix}-img-src`;
  const imgAltId = `${idPrefix}-img-alt`;
  const hrefId = `${idPrefix}-href`;
  const { ColorField, Select } = useCloudToolbar() ?? {};

  const fileInputRef = useRef<HTMLInputElement>(null);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  const [uploadingImage, setUploadingImage] = useState(false);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [textDraft, setTextDraft] = useState(selected?.text ?? '');
  const [imageAltDraft, setImageAltDraft] = useState(selected?.imageAlt ?? '');
  const [hrefDraft, setHrefDraft] = useState(selected?.href ?? '');
  const [imageSrcDraft, setImageSrcDraft] = useState(selected?.imageSrc ?? '');
  const [styleDrafts, setStyleDrafts] = useState<StyleDraftMap>(() => buildStyleDrafts(selected));
  const [opacityDraft, setOpacityDraft] = useState<string | null>(null);

  // Sync all local input drafts whenever selection changes or an external state transition
  // (Undo / Redo / Discard / Save / iframe computed-style hydration) increments `syncVersion`.
  useEffect(() => {
    setTextDraft(selected?.text ?? '');
    setImageAltDraft(selected?.imageAlt ?? '');
    setHrefDraft(selected?.href ?? '');
    setImageSrcDraft(selected?.imageSrc ?? '');
    setStyleDrafts(buildStyleDrafts(selected));
    setOpacityDraft(null);
    setUrlError(null);
    // Intentionally keyed on element identity + explicit syncVersion so typing invalid/intermediate
    // CSS values or whitespace never snaps back on keystrokes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.selector, selected?.elementId, syncVersion]);

  const percent = opacityPercent(selected?.styles.opacity);
  const disabled = !writable || saving || agentBusy;

  function coalesceFor(field: string): string | undefined {
    return selected ? `${selected.selector}:${field}` : undefined;
  }

  function applyOpacity(value: number) {
    const bounded = Math.max(0, Math.min(100, value));
    onApplyPatch({ opacity: String(Number((bounded / 100).toFixed(6))) }, { coalesceKey: coalesceFor('opacity') });
  }

  function handleCssTextChange(prop: EditableCssDraftProp, rawValue: string) {
    setStyleDrafts(prev => ({ ...prev, [prop]: rawValue }));
    const trimmed = rawValue.trim();
    if (!trimmed) {
      onApplyPatch({ [prop]: '' }, { coalesceKey: coalesceFor(prop) });
      return;
    }
    if (isCssPropertyValueAccepted(prop as CloudVisualStyleProp, trimmed)) {
      onApplyPatch({ [prop]: trimmed }, { coalesceKey: coalesceFor(prop) });
    }
  }

  function handleCssTextBlur(prop: EditableCssDraftProp) {
    if (!selected) return;
    const trimmed = styleDrafts[prop].trim();
    if (!trimmed) {
      onApplyPatch({ [prop]: '' }, { coalesceKey: coalesceFor(prop) });
      return;
    }
    if (isCssPropertyValueAccepted(prop as CloudVisualStyleProp, trimmed)) {
      onApplyPatch({ [prop]: trimmed }, { coalesceKey: coalesceFor(prop) });
      return;
    }
    setStyleDrafts(prev => ({ ...prev, [prop]: selected.styles[prop] }));
  }

  async function handleImageFile(file: File) {
    const targetSelector = selectedRef.current?.selector;
    const targetElementId = selectedRef.current?.elementId;
    if (!targetSelector) return;
    setUrlError(null);
    setUploadingImage(true);
    try {
      const stagedPath = await onUploadImage(file);
      if (stagedPath) {
        onApplyPatch(
          { imageSrc: stagedPath },
          { target: { selector: targetSelector, elementId: targetElementId } },
        );
        if (
          selectedRef.current?.selector === targetSelector
          && selectedRef.current?.elementId === targetElementId
        ) {
          setImageSrcDraft(stagedPath);
        }
      }
    } catch (cause) {
      setUrlError(cause instanceof Error ? cause.message : copy.badImageUrl);
    } finally {
      setUploadingImage(false);
    }
  }

  const fields = (
    <div className={styles.visualScroll} ref={scrollRef}>
      {!writable && (
        <span className={styles.badge} role="status">{copy.readOnlyNotice}</span>
      )}

      {agentBusy && (
        <p className={styles.notice} role="status">{copy.agentBusyNotice}</p>
      )}

      {conflict && writable && (
        <div className={styles.conflictBox} role="alert">
          <p>{copy.conflictNotice}</p>
          <div className={styles.row}>
            <Button variant="primary" size="sm"
              type="button"
              disabled={disabled}
              onClick={() => onSave(true)}
            >
              {copy.overwrite}
            </Button>
            <Button variant="ghost" size="xs"
              type="button"
              disabled={saving}
              onClick={onDiscard}
            >
              {copy.discardAndReload}
            </Button>
          </div>
        </div>
      )}

      {!selected ? (
        <p className={styles.visualEmpty}>{copy.empty}</p>
      ) : (
        <div className={styles.visualBody}>
          {writable && selected.canDelete === false && (
            <p className={styles.notice} role="status" data-testid="cloud-visual-last-element-notice">
              {copy.cannotDeleteLastEl}
            </p>
          )}

          {selected.isTextEditable && !selected.isImage && (
            <label className={styles.visualField}>
              <span>{copy.text}</span>
              <Textarea
                aria-label={copy.text}
                rows={3}
                disabled={disabled}
                value={textDraft}
                onChange={e => {
                  const nextVal = e.target.value;
                  setTextDraft(nextVal);
                  // Keep sole direct text node alive on mixed icon+text controls while user clears to retype.
                  if (selected.hasElementChildren && !nextVal.trim()) return;
                  onApplyPatch({ text: nextVal }, { coalesceKey: coalesceFor('text') });
                }}
                onBlur={() => {
                  if (selected.hasElementChildren && !textDraft.trim()) {
                    setTextDraft(selected.text);
                  }
                }}
              />
            </label>
          )}

          {selected.isImage && (
            <div className={styles.visualField}>
              <label htmlFor={imgSrcId}>{copy.imageUrl}</label>
              <Input
                id={imgSrcId}
                type="text"
                disabled={disabled || uploadingImage}
                value={imageSrcDraft}
                placeholder={copy.imagePlaceholder}
                onChange={e => {
                  const nextVal = e.target.value;
                  setImageSrcDraft(nextVal);
                  if (!nextVal.trim()) {
                    setUrlError(null);
                    onApplyPatch({ imageSrc: '' }, { coalesceKey: coalesceFor('imageSrc') });
                    return;
                  }
                  const safe = sanitizeVisualImageSrc(nextVal);
                  if (safe === null) {
                    setUrlError(copy.badImageUrl);
                    return;
                  }
                  setUrlError(null);
                  onApplyPatch({ imageSrc: safe }, { coalesceKey: coalesceFor('imageSrc') });
                }}
              />
              {writable && (
                <div className={styles.row}>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                    data-testid="cloud-visual-image-upload"
                    style={{ display: 'none' }}
                    onChange={e => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f) void handleImageFile(f);
                    }}
                  />
                  <Button variant="secondary" size="xs" icon={<RiUploadLine />}
                    type="button"
                    disabled={disabled || uploadingImage}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    {uploadingImage ? copy.uploading : copy.uploadImage}
                  </Button>
                </div>
              )}
              <label htmlFor={imgAltId}>{copy.altText}</label>
              <Input
                id={imgAltId}
                type="text"
                disabled={disabled}
                value={imageAltDraft}
                onChange={e => {
                  const nextVal = e.target.value;
                  setImageAltDraft(nextVal);
                  onApplyPatch({ imageAlt: nextVal }, { coalesceKey: coalesceFor('imageAlt') });
                }}
              />
            </div>
          )}

          {selected.isLinkOrButton && (
            <div className={styles.visualField}>
              <label htmlFor={hrefId}>{copy.linkUrl}</label>
              <Input
                id={hrefId}
                type="text"
                disabled={disabled}
                value={hrefDraft}
                placeholder="https://example.com"
                onChange={e => {
                  const nextVal = e.target.value;
                  setHrefDraft(nextVal);
                  if (!nextVal.trim()) {
                    setUrlError(null);
                    onApplyPatch({ href: '' }, { coalesceKey: coalesceFor('href') });
                    return;
                  }
                  const safe = sanitizeVisualHref(nextVal);
                  if (safe === null) {
                    setUrlError(copy.badLinkUrl);
                    return;
                  }
                  setUrlError(null);
                  onApplyPatch({ href: safe }, { coalesceKey: coalesceFor('href') });
                }}
              />
            </div>
          )}

          {urlError && <p className={styles.visualError} role="alert">{urlError}</p>}

          <div className={styles.visualColors}>
            {(['color', 'backgroundColor'] as const).map(prop => {
              const label = prop === 'color' ? copy.textColor : copy.bgColor;
              return ColorField ? (
                <ColorField key={`${selected.selector}:${prop}`} label={label}
                  value={selected.styles[prop] || (prop === 'color' ? '#000000' : 'transparent')}
                  disabled={disabled} allowCssValue
                  onPreview={value => onPreviewColor?.({ [prop]: value })}
                  onCommit={async value => {
                    // Keep the preview until React supplies the committed color.
                    if (isCssPropertyValueAccepted(prop, value)) onApplyPatch({ [prop]: value.trim() });
                  }}
                />
              ) : (
                <label key={prop} className={styles.visualField}>
                  <span>{label}</span>
                  <Input type="text" disabled={disabled} value={styleDrafts[prop]}
                    onChange={e => handleCssTextChange(prop, e.target.value)}
                    onBlur={() => handleCssTextBlur(prop)} />
                </label>
              );
            })}
          </div>
          <div className={styles.visualGrid}>
            <label className={styles.visualField}>
              <span>{copy.fontSize}</span>
              <Input
                type="text"
                disabled={disabled}
                placeholder="16px"
                value={styleDrafts.fontSize}
                onChange={e => handleCssTextChange('fontSize', e.target.value)}
                onBlur={() => handleCssTextBlur('fontSize')}
              />
            </label>

            <div className={styles.visualField}>
              <span>{copy.fontWeight}</span>
              {Select ? (
                <Select label={copy.fontWeight} appearance="boxed" disabled={disabled}
                  value={selected.styles.fontWeight}
                  options={[
                    { value: '', label: copy.defaultWeight },
                    ...['400', '500', '600', '700', '800'].map(value => ({ value, label: value })),
                  ]}
                  onCommit={fontWeight => onApplyPatch({ fontWeight })}
                />
              ) : <span>{selected.styles.fontWeight || copy.defaultWeight}</span>}
            </div>

            <div className={`${styles.visualField} ${styles.visualFull}`}>
              <span>{copy.textAlign}</span>
              <div className={styles.row} role="group" aria-label={copy.textAlign}>
                {([
                  ['left', copy.alignLeft, RiAlignLeft],
                  ['center', copy.alignCenter, RiAlignCenter],
                  ['right', copy.alignRight, RiAlignRight],
                ] as const).map(([align, label, Icon]) => (
                  <CloudToolbarButton
                    key={align} icon={<Icon />} label={label}
                    type="button"
                    aria-pressed={selected.styles.textAlign === align}
                    disabled={disabled}
                    onClick={() => onApplyPatch({ textAlign: align })}
                  />
                ))}
              </div>
            </div>

            <label className={styles.visualField}>
              <span>{copy.lineHeight}</span>
              <Input
                type="text"
                disabled={disabled}
                placeholder="1.5"
                value={styleDrafts.lineHeight}
                onChange={e => handleCssTextChange('lineHeight', e.target.value)}
                onBlur={() => handleCssTextBlur('lineHeight')}
              />
            </label>

            <label className={styles.visualField}>
              <span>{copy.borderRadius}</span>
              <Input
                type="text"
                disabled={disabled}
                placeholder="8px"
                value={styleDrafts.borderRadius}
                onChange={e => handleCssTextChange('borderRadius', e.target.value)}
                onBlur={() => handleCssTextBlur('borderRadius')}
              />
            </label>
          </div>
          <div className={styles.visualGrid}>
            {(['padding', 'margin'] as const).map(prop => (
              <VisualSpacingField
                key={`${selected.selector}:${syncVersion}:${prop}`}
                property={prop}
                value={selected.styles[prop]}
                copy={copy}
                disabled={disabled}
                onChange={(value, side) => onApplyPatch(
                  { [prop]: value }, { coalesceKey: coalesceFor(side ? `${prop}-${side}` : prop) },
                )}
              />
            ))}

            <div className={styles.visualFull}>
              <span>{copy.opacity}</span>
              <div className={styles.opacity}>
                <Slider label={copy.opacity} min={0} max={100} value={percent} disabled={disabled}
                  onPreview={value => setOpacityDraft(String(value))}
                  onCommit={value => { setOpacityDraft(null); applyOpacity(value); }} />
                <label className={styles.opacityValue}>
                  <Input aria-label={copy.opacity} type="text" inputMode="decimal" disabled={disabled}
                    style={{ paddingInline: '6px 24px', textAlign: 'end' }}
                    value={opacityDraft ?? String(percent)}
                    onChange={e => {
                      const text = e.target.value.trim().replace(/%$/, '');
                      if (!/^\d*\.?\d*$/.test(text)) return;
                      setOpacityDraft(text);
                      if (text && text !== '.') applyOpacity(Number(text));
                    }}
                    onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                    onBlur={() => setOpacityDraft(null)} />
                  <span>%</span>
                </label>
              </div>
            </div>
          </div>
        </div>
      )}

      {children}
    </div>
  );

  const deleteBlocked = selected?.canDelete === false;
  return (
    <aside ref={panelRef} className={styles.visualPanel} data-testid="cloud-visual-edit-panel" aria-label={copy.title}>
      <div className={styles.visualPanelHeader}>
        <div {...handleProps} className={styles.visualHandle} role="group" tabIndex={0}
          aria-label={copy.movePanel} aria-keyshortcuts="ArrowUp ArrowRight ArrowDown ArrowLeft"
          data-testid="cloud-visual-panel-handle">
          <RiDraggable size={16} aria-hidden="true" />
          {selected && <span className={styles.visualTag}>&lt;{selected.tagName}&gt;</span>}
          <strong className={styles.visualElLabel} dir="auto">{selected?.label || copy.title}</strong>
          {dirty && <span className={styles.badge} data-testid="cloud-visual-dirty-badge">{copy.unsaved}</span>}
        </div>
        <CloudToolbarButton label={t('common.close')} icon={<RiCloseLine />} onClick={onClose} />
      </div>
      {fields}
      {writable && (selected || dirty || canUndo || canRedo) && (
        <div className={styles.visualPanelActions}>
          <CloudToolbarButton label={copy.undo} icon={<RiArrowGoBackLine />}
            disabled={!canUndo || disabled} onClick={onUndo} />
          <CloudToolbarButton label={copy.redo} icon={<RiArrowGoForwardLine />}
            disabled={!canRedo || disabled} onClick={onRedo} />
          {selected && (
            <CloudToolbarButton label={deleteBlocked ? copy.cannotDeleteLastEl : copy.deleteEl}
              icon={<RiDeleteBinLine />} data-testid="cloud-visual-delete-button"
              disabled={disabled || deleteBlocked} onClick={() => onApplyPatch({ delete: true })} />
          )}
          <span className={styles.fill} />
          <div className={styles.actionPair}>
            <Button variant="secondary" size="sm" type="button" disabled={!dirty || saving} onClick={onDiscard}>
              {copy.discard}
            </Button>
            <Button variant="primary" size="sm" type="button"
              disabled={!dirty || disabled || conflict} onClick={() => onSave(false)}>
              {busy ? copy.retrySave : copy.saveVersion}
            </Button>
          </div>
        </div>
      )}
    </aside>
  );
}
