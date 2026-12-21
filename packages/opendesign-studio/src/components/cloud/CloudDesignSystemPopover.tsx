import { Brush, Check, ChevronDown, Search, X } from '../../shims/lucide-icons';
import { Popover, PopoverContent, PopoverTrigger } from 'open-design-ui-tabs/popover';
import { useMemo, useState } from 'react';
import { useI18n } from '../../i18n';
import type { DesignSystemSummary } from '../../providers/design-cloud-client';
import styles from './CloudDesignSystemPopover.module.css';

export function CloudDesignSystemPopover({
  systems,
  selected,
  disabled = false,
  onSelect,
  onPreviewAll,
}: {
  systems: readonly DesignSystemSummary[];
  selected?: DesignSystemSummary;
  disabled?: boolean;
  onSelect: (system?: DesignSystemSummary) => void;
  onPreviewAll: (initialId?: string) => void;
}) {
  const { locale, t } = useI18n();
  const isZh = locale === 'zh-CN';
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return systems;
    return systems.filter(item =>
      `${item.name} ${item.category} ${item.description}`.toLowerCase().includes(q),
    );
  }, [systems, query]);

  const previewSystem = useMemo(() => {
    if (hoveredId) {
      const hit = filtered.find(item => item.id === hoveredId) ?? systems.find(item => item.id === hoveredId);
      if (hit) return hit;
    }
    return selected ?? filtered[0] ?? systems[0];
  }, [hoveredId, filtered, systems, selected]);

  return (
    <Popover open={open} onOpenChange={next => { setOpen(next); if (!next) setHoveredId(null); }}>
      <PopoverTrigger
        className={styles.trigger}
        data-active={selected ? 'true' : undefined}
        disabled={disabled || !systems.length}
        aria-label={t('chat.plus.designSystem')}
      >
        <Brush size={14} />
        <span className={styles.triggerLabel}>{selected ? selected.name : t('chat.plus.designSystem')}</span>
        <ChevronDown size={14} />
      </PopoverTrigger>
      <PopoverContent side="top" align="start" sideOffset={8} className={styles.popover}>
        <div className={styles.header}>
          <label className={styles.search}>
            <Search size={14} />
            <input
              type="search"
              value={query}
              placeholder={isZh ? '搜索设计体系…' : 'Search design systems…'}
              aria-label={isZh ? '搜索设计体系' : 'Search design systems'}
              onChange={event => setQuery(event.currentTarget.value)}
            />
            {query && (
              <button type="button" className={styles.clearInput} aria-label={isZh ? '清除搜索' : 'Clear search'} onClick={() => setQuery('')}>
                <X size={12} />
              </button>
            )}
          </label>
          {selected && (
            <button
              type="button"
              className={styles.headerAction}
              onClick={() => { onSelect(undefined); setOpen(false); }}
            >
              {isZh ? '清除' : 'Clear'}
            </button>
          )}
          <button
            type="button"
            className={styles.headerActionPrimary}
            onClick={() => { setOpen(false); onPreviewAll(previewSystem?.id); }}
          >
            {isZh ? '预览全部' : 'Preview all'}
          </button>
        </div>

        <div className={styles.body}>
          <div className={styles.listCol} role="listbox" aria-label={isZh ? '官方设计体系预设' : 'Official design system presets'}>
            <button
              type="button"
              role="option"
              aria-selected={!selected}
              className={styles.listItem}
              data-active={!selected ? 'true' : undefined}
              onMouseEnter={() => setHoveredId(null)}
              onClick={() => { onSelect(undefined); setOpen(false); }}
            >
              <span className={styles.noneIcon} aria-hidden="true">∅</span>
              <span className={styles.listName}>{isZh ? '不指定设计体系' : 'No design system'}</span>
              {!selected && <Check size={14} className={styles.check} />}
            </button>

            <div className={styles.sectionLabel}>
              {isZh ? `官方预设 (${filtered.length})` : `Official presets (${filtered.length})`}
            </div>

            {filtered.length === 0 ? (
              <p className={styles.empty}>{isZh ? '没有匹配的设计体系' : 'No matching design systems'}</p>
            ) : (
              filtered.map(item => {
                const isSelected = selected?.id === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={styles.listItem}
                    data-active={isSelected ? 'true' : undefined}
                    onMouseEnter={() => setHoveredId(item.id)}
                    onFocus={() => setHoveredId(item.id)}
                    onClick={() => { onSelect(item); setOpen(false); }}
                  >
                    <span className={styles.miniSwatches} aria-hidden="true">
                      {item.swatches.slice(0, 4).map((color, idx) => (
                        <i key={idx} style={{ background: color }} />
                      ))}
                    </span>
                    <span className={styles.listName}>{item.name}</span>
                    {isSelected && <Check size={14} className={styles.check} />}
                  </button>
                );
              })
            )}
          </div>

          <div className={styles.previewCol}>
            {previewSystem ? (
              <>
                <div className={styles.previewHead}>
                  <strong>{previewSystem.name}</strong>
                  <span className={styles.categoryBadge}>{previewSystem.category}</span>
                </div>
                <p className={styles.previewDesc}>{previewSystem.description}</p>
                <div className={styles.swatchBar}>
                  {previewSystem.swatches.slice(0, 6).map((color, idx) => (
                    <span key={idx} className={styles.swatchTile} style={{ background: color }} title={color} />
                  ))}
                </div>
                <div className={styles.previewFoot}>
                  <button
                    type="button"
                    className={styles.useBtn}
                    onClick={() => { onSelect(previewSystem); setOpen(false); }}
                  >
                    {selected?.id === previewSystem.id
                      ? (isZh ? '已选中当前体系' : 'Selected')
                      : (isZh ? '使用此设计体系' : 'Use this system')}
                  </button>
                </div>
              </>
            ) : (
              <p className={styles.empty}>{isZh ? '选择左侧预设查看配色与风格' : 'Hover or pick a preset to preview'}</p>
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
