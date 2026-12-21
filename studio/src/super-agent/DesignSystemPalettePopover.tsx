import { Button } from 'open-design-ui/button';
import { useEffect, useMemo, useState } from 'react';
import { CloudDesignSystemsModal } from '../../../packages/opendesign-studio/src/components/cloud/CloudCatalogGallery';
import { OpenDesignLocaleProvider } from '../../../packages/opendesign-studio/src/i18n';
import type {
  DesignCloudClient,
  DesignSystemDetail as CloudDesignSystemDetail,
  DesignSystemPreviewPage,
  DesignSystemSummary as CloudDesignSystemSummary,
} from '../../../packages/opendesign-studio/src/providers/design-cloud-client';
import { Popover } from '../components/ui/Popover';
import { designClient } from '../design/designClient';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import styles from './DesignSystemPalettePopover.module.css';

export interface PaletteDesignSystemItem {
  id: string;
  name: string;
  category: string;
  description: string;
  swatches: readonly string[];
  previewPages?: readonly DesignSystemPreviewPage[];
}

type RawCatalogSystem = {
  id?: unknown;
  name?: unknown;
  title?: unknown;
  category?: unknown;
  description?: unknown;
  swatches?: unknown;
  previewPages?: unknown;
};

function normalizePaletteSystem(raw: RawCatalogSystem): PaletteDesignSystemItem | null {
  if (!raw || typeof raw.id !== 'string' || !raw.id.trim()) return null;
  const label = typeof raw.name === 'string' && raw.name.trim()
    ? raw.name.trim()
    : (typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : raw.id);
  const previewPages = Array.isArray(raw.previewPages)
    ? (raw.previewPages.filter(
        (page): page is DesignSystemPreviewPage =>
          Boolean(page && typeof page === 'object' && typeof (page as DesignSystemPreviewPage).path === 'string'),
      ))
    : [];
  return {
    id: raw.id,
    name: label,
    category: typeof raw.category === 'string' ? raw.category : '',
    description: typeof raw.description === 'string' ? raw.description : '',
    swatches: Array.isArray(raw.swatches) ? raw.swatches.filter((c): c is string => typeof c === 'string') : [],
    previewPages,
  };
}

let cachedDesignSystems: PaletteDesignSystemItem[] | null = null;
let inflightDesignSystems: Promise<PaletteDesignSystemItem[]> | null = null;

export function resetDesignSystemsPaletteCache(): void {
  cachedDesignSystems = null;
  inflightDesignSystems = null;
}

async function loadCloudFallbackDesignSystems(): Promise<PaletteDesignSystemItem[]> {
  try {
    const res = await fetch('/api/design/design-systems', { credentials: 'same-origin' });
    if (!res.ok) return [];
    const data = await res.json();
    const rawRows: unknown[] = Array.isArray(data)
      ? data
      : Array.isArray(data?.designSystems)
        ? data.designSystems
        : Array.isArray(data?.systems)
          ? data.systems
          : [];
    return rawRows
      .map(item => normalizePaletteSystem(item as RawCatalogSystem))
      .filter((item): item is PaletteDesignSystemItem => item !== null);
  } catch {
    return [];
  }
}

async function loadPublicDesignSystems(): Promise<PaletteDesignSystemItem[]> {
  if (cachedDesignSystems) return cachedDesignSystems;
  if (!inflightDesignSystems) {
    inflightDesignSystems = (async () => {
      try {
        const res = await designClient.listSystems();
        const normalized = (res?.systems ?? [])
          .map(item => normalizePaletteSystem(item as unknown as RawCatalogSystem))
          .filter((item): item is PaletteDesignSystemItem => item !== null);
        if (normalized.length > 0) {
          cachedDesignSystems = normalized;
          return normalized;
        }
      } catch {
        // Fall through to standalone cloud endpoint when Studio catalog route is unavailable.
      }
      const fallback = await loadCloudFallbackDesignSystems();
      if (fallback.length > 0) cachedDesignSystems = fallback;
      return fallback;
    })().finally(() => { inflightDesignSystems = null; });
  }
  return inflightDesignSystems;
}

export function DesignSystemPalettePopover({
  selectedId,
  selectedName,
  disabled = false,
  open,
  onOpenChange,
  onSelect,
  onPreviewAll,
}: {
  selectedId?: string | null;
  selectedName?: string | null;
  disabled?: boolean;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onSelect: (system: { id: string; name: string } | null) => void;
  onPreviewAll?: (initialId?: string) => void;
}) {
  const { locale } = useI18n();
  const isZh = (locale ?? '').toLowerCase().startsWith('zh');
  const [systems, setSystems] = useState<PaletteDesignSystemItem[]>(() => cachedDesignSystems ?? []);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [galleryInitialId, setGalleryInitialId] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (!open || systems.length > 0) return;
    let cancelled = false;
    setLoading(true);
    void loadPublicDesignSystems().then(rows => {
      if (!cancelled) {
        setSystems(rows);
        setLoading(false);
      }
    });
    return () => { cancelled = true; };
  }, [open, systems.length]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return systems;
    return systems.filter(item =>
      `${item.name} ${item.category} ${item.description}`.toLowerCase().includes(q),
    );
  }, [systems, query]);

  const selectedSystem = useMemo(
    () => (selectedId ? systems.find(item => item.id === selectedId) : undefined),
    [selectedId, systems],
  );

  const previewSystem = useMemo(() => {
    if (hoveredId) {
      const hit = filtered.find(item => item.id === hoveredId) ?? systems.find(item => item.id === hoveredId);
      if (hit) return hit;
    }
    return selectedSystem ?? filtered[0] ?? systems[0];
  }, [hoveredId, filtered, systems, selectedSystem]);

  const triggerLabel = selectedName || selectedSystem?.name || (isZh ? '设计体系' : 'Design system');

  const cloudSystems = useMemo<CloudDesignSystemSummary[]>(
    () => systems.map(item => ({
      id: item.id,
      name: item.name,
      category: item.category,
      description: item.description,
      swatches: item.swatches,
      previewPages: item.previewPages ?? [],
      readOnly: true,
    })),
    [systems],
  );

  const paletteModalClient = useMemo(() => ({
    getDesignSystem: async (id: string, signal?: AbortSignal): Promise<CloudDesignSystemDetail> => {
      const match = systems.find(item => item.id === id);
      try {
        const res = await designClient.getSystem(id, signal);
        const sys = res?.system;
        if (sys && typeof sys.designMd === 'string') {
          return {
            id: sys.id,
            name: sys.title || match?.name || sys.id,
            category: sys.category || match?.category || '',
            description: sys.description || match?.description || '',
            swatches: Array.isArray(sys.swatches) ? sys.swatches : (match?.swatches ?? []),
            previewPages: match?.previewPages ?? [],
            readOnly: true,
            designMd: sys.designMd,
            tokensCss: typeof sys.tokensCss === 'string' ? sys.tokensCss : null,
          };
        }
      } catch {
        // Fall back to cloud endpoint if Studio catalog detail route is unavailable.
      }
      const cloudRes = await fetch(`/api/design/design-systems/${encodeURIComponent(id)}`, { credentials: 'same-origin', signal });
      if (!cloudRes.ok) throw new Error(`HTTP ${cloudRes.status}`);
      return cloudRes.json() as Promise<CloudDesignSystemDetail>;
    },
    buildDesignSystemPreviewUrl: (id: string, page: string) =>
      `/api/design/design-systems/${encodeURIComponent(id)}/preview/${encodeURIComponent(page)}`,
  }) as unknown as DesignCloudClient, [systems]);

  const handlePreviewAll = () => {
    const initialId = previewSystem?.id;
    onOpenChange(false);
    if (onPreviewAll) {
      onPreviewAll(initialId);
      return;
    }
    setGalleryInitialId(initialId);
    setGalleryOpen(true);
  };

  return (
    <>
    <Popover
      open={open}
      onOpenChange={next => { onOpenChange(next); if (!next) setHoveredId(null); }}
      side="top"
      align="start"
      initialFocus={false}
      aria-label={isZh ? '选择设计体系' : 'Choose design system'}
      className={styles.popover}
      trigger={
        <Button
          variant="plain"
          type="button"
          className="om-sa-composer-top-pill"
          aria-label={isZh ? '调色板 · 选择设计体系' : 'Palette · Choose design system'}
          data-active={Boolean(selectedId) || open || undefined}
          data-open={open || undefined}
          disabled={disabled}
        >
          <RemixIcon name="palette-line" size={13} />
          <span className="om-sa-composer-top-pill-label">{triggerLabel}</span>
          {selectedId ? (
            <span
              role="button"
              tabIndex={0}
              className={styles.clearChip}
              aria-label={isZh ? '移除设计体系' : 'Remove design system'}
              onClick={event => {
                event.stopPropagation();
                onSelect(null);
              }}
              onKeyDown={event => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.stopPropagation();
                  event.preventDefault();
                  onSelect(null);
                }
              }}
            >
              <RemixIcon name="close-line" size={12} />
            </span>
          ) : (
            <RemixIcon name="arrow-down-s-line" size={14} className="om-sa-pill-chevron" />
          )}
        </Button>
      }
    >
      <div className={styles.shell}>
        <div className={styles.header}>
          <label className={styles.search}>
            <RemixIcon name="search-line" size={14} />
            <input
              type="search"
              value={query}
              placeholder={isZh ? '搜索 152 套设计体系…' : 'Search 152 design systems…'}
              aria-label={isZh ? '搜索设计体系' : 'Search design systems'}
              onChange={event => setQuery(event.currentTarget.value)}
            />
          </label>
          {selectedId && (
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => { onSelect(null); onOpenChange(false); }}
            >
              {isZh ? '清除' : 'Clear'}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            type="button"
            disabled={loading && systems.length === 0}
            onClick={handlePreviewAll}
          >
            {isZh ? '预览全部' : 'Preview all'}
          </Button>
        </div>

        <div className={styles.body}>
          <div className={styles.listCol} role="listbox" aria-label={isZh ? '官方预设' : 'Official presets'}>
            <Button
              variant="plain"
              type="button"
              role="option"
              aria-selected={!selectedId}
              className={styles.listItem}
              data-active={!selectedId ? 'true' : undefined}
              onMouseEnter={() => setHoveredId(null)}
              onClick={() => { onSelect(null); onOpenChange(false); }}
            >
              <span className={styles.noneIcon} aria-hidden="true">∅</span>
              <span className={styles.listName}>{isZh ? '不指定设计体系' : 'No design system'}</span>
              {!selectedId && <RemixIcon name="check-line" size={14} />}
            </Button>

            <div className={styles.sectionLabel}>
              {loading
                ? (isZh ? '正在加载官方预设…' : 'Loading official presets…')
                : (isZh ? `官方预设 (${filtered.length})` : `Official presets (${filtered.length})`)}
            </div>

            {!loading && filtered.length === 0 ? (
              <p className={styles.empty}>{isZh ? '暂无匹配的设计体系' : 'No matching design systems'}</p>
            ) : (
              filtered.map(item => {
                const active = selectedId === item.id;
                return (
                  <Button
                    key={item.id}
                    variant="plain"
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={styles.listItem}
                    data-active={active ? 'true' : undefined}
                    onMouseEnter={() => setHoveredId(item.id)}
                    onFocus={() => setHoveredId(item.id)}
                    onClick={() => { onSelect({ id: item.id, name: item.name }); onOpenChange(false); }}
                  >
                    <span className={styles.miniSwatches} aria-hidden="true">
                      {(item.swatches ?? []).slice(0, 4).map((color, idx) => (
                        <i key={idx} style={{ background: color }} />
                      ))}
                    </span>
                    <span className={styles.listName}>{item.name}</span>
                    {active && <RemixIcon name="check-line" size={14} />}
                  </Button>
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
                  {(previewSystem.swatches ?? []).slice(0, 6).map((color, idx) => (
                    <span key={idx} className={styles.swatchTile} style={{ background: color }} title={color} />
                  ))}
                </div>
                <div className={styles.previewFoot}>
                  <Button
                    variant="primary"
                    size="sm"
                    type="button"
                    onClick={() => { onSelect({ id: previewSystem.id, name: previewSystem.name }); onOpenChange(false); }}
                  >
                    {selectedId === previewSystem.id
                      ? (isZh ? '已选中当前体系' : 'Selected')
                      : (isZh ? '使用此体系' : 'Use system')}
                  </Button>
                </div>
              </>
            ) : (
              <p className={styles.empty}>{isZh ? '悬停左侧预设查看详情' : 'Hover a preset to preview'}</p>
            )}
          </div>
        </div>
      </div>
    </Popover>
    {galleryOpen && (
      <OpenDesignLocaleProvider locale={locale}>
        <CloudDesignSystemsModal
          client={paletteModalClient}
          systems={cloudSystems}
          initialSystemId={galleryInitialId}
          onAttachSystem={sys => {
            onSelect({ id: sys.id, name: sys.name });
            setGalleryOpen(false);
          }}
          onCreateWithSystem={sys => {
            onSelect({ id: sys.id, name: sys.name });
            setGalleryOpen(false);
          }}
          onClose={() => setGalleryOpen(false)}
        />
      </OpenDesignLocaleProvider>
    )}
    </>
  );
}
