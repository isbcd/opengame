import './assets.css';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { assetMediaUrl } from '../../../shared/asset-library';
import { rankSearchResults } from '../../../shared/fuzzy-search';
import { findTechniqueStudio } from '../../../shared/studio-catalog';
import { Tooltip } from '../components/ui/Tooltip';
import {
  ASSET_WORKSPACE_NARROW_MAX_WIDTH,
  contentInlineSize,
  resolveAssetGridLayout,
} from '../hooks/useVirtualGridRows';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import type { StudioProduct } from '../scenario/productLibrary';
import {
  currentStudioProducts,
  refreshStudioProducts,
  setPendingAdsProductSelection,
  subscribeStudioProducts,
} from '../scenario/productStore';
import { initializeWorkspaceHistory, workspaceHistoryIndex, writeWorkspaceHistory } from '../utils/workspaceHistory';
import { getPrivateStorageEpoch, isCurrentPrivateStorageEpoch, subscribePrivateStorageInvalidation } from './swrCache';
import { workspacePageHref } from './workspacePageRouting';

function estimateProductRowColumns(): number {
  if (typeof window === 'undefined') return 4;
  const sidebarWidth = window.innerWidth >= 768 ? 232 : 0;
  const workspaceWidth = Math.max(0, window.innerWidth - sidebarWidth);
  const galleryPadding = workspaceWidth <= ASSET_WORKSPACE_NARROW_MAX_WIDTH ? 32 : 48;
  const galleryWidth = Math.max(1, workspaceWidth - galleryPadding);
  return resolveAssetGridLayout({
    galleryWidth,
    workspaceWidth,
    inAssetsMain: true,
    compact: false,
  }).columns;
}

export type MyProducts = {
  products: StudioProduct[];
  loading: boolean;
  error: boolean;
  retry: () => void;
};

/**
 * Saved products from Marketing Studio and scenario workflows, surfaced in Workspace Assets
 * so users can inspect, manage, and reuse them across campaigns.
 */
export function useMyProducts(active: boolean): MyProducts {
  const [products, setProducts] = useState<StudioProduct[]>(currentStudioProducts);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => subscribeStudioProducts(() => setProducts(currentStudioProducts())), []);

  useEffect(() => subscribePrivateStorageInvalidation(() => {
    setProducts([]);
    setError(false);
    setLoading(false);
  }), []);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const epoch = getPrivateStorageEpoch();
    setProducts(currentStudioProducts());
    setLoading(true);
    setError(false);
    refreshStudioProducts()
      .then(list => {
        if (cancelled || !isCurrentPrivateStorageEpoch(epoch)) return;
        setProducts(list);
      })
      .catch(() => {
        if (cancelled || !isCurrentPrivateStorageEpoch(epoch)) return;
        setError(true);
      })
      .finally(() => {
        if (!cancelled && isCurrentPrivateStorageEpoch(epoch)) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [active, attempt]);

  return {
    products,
    loading,
    error,
    retry: useCallback(() => {
      setError(false);
      setAttempt(value => value + 1);
    }, []),
  };
}

/** Opens Marketing Studio and optionally queues a saved product to be pre-selected in the composer. */
export function openMarketingStudioWithProduct(product?: StudioProduct): void {
  const studio = findTechniqueStudio('ads');
  if (!studio) return;
  setPendingAdsProductSelection(product ?? null);
  const target = new URL(workspacePageHref(location.href, { specialty: studio, skill: null, templates: false }), location.href);
  initializeWorkspaceHistory();
  const index = workspaceHistoryIndex();
  writeWorkspaceHistory(target, false, { page: index === null ? null : { href: location.href, index }, settings: null });
}

function formatProductSubtitle(product: StudioProduct, t: ReturnType<typeof useI18n>['t']): string {
  if (product.url) {
    try {
      return new URL(product.url).hostname.replace(/^www\./, '');
    } catch {
      return product.url;
    }
  }
  if (product.description) return product.description;
  return t('{count} photos', { count: product.images.length });
}

function ProductAssetTile({
  product,
  deleting = false,
  onEdit,
  onDelete,
  onUseInAds,
}: {
  product: StudioProduct;
  deleting?: boolean;
  onEdit: (product: StudioProduct) => void;
  onDelete?: (product: StudioProduct) => void;
  onUseInAds: (product: StudioProduct) => void;
}) {
  const { t } = useI18n();
  const cover = product.images[0];
  const subtitle = formatProductSubtitle(product, t);

  return (
    <div className="om-asset-tile om-card om-asset-product-tile" data-product-asset={product.id}>
      <Button
        variant="plain"
        className="om-nav-item om-asset-open"
        aria-label={product.name}
        onClick={() => onEdit(product)}
      >
        <span className="om-asset-preview om-media-surface" data-kind="product">
          {cover ? (
            <img src={assetMediaUrl(cover.assetId, cover.versionId)} alt={product.name} loading="lazy" decoding="async" />
          ) : (
            <div className="om-asset-media-symbol">
              <RemixIcon name="box-3-line" size={32} />
            </div>
          )}
          {product.images.length > 1 && (
            <span className="om-asset-product-count">
              {t('{count} photos', { count: product.images.length })}
            </span>
          )}
        </span>
        <span className="om-asset-tile-caption">
          <strong title={product.name}>{product.name}</strong>
          <span className="om-muted" title={subtitle}>{subtitle}</span>
        </span>
      </Button>
      <div className="om-asset-product-actions">
        <Tooltip label={t('Use in Marketing Studio')}>
          <IconButton
            variant="plain"
            size="sm"
            className="om-asset-product-action"
            aria-label={t('Use in Marketing Studio')}
            icon={<RemixIcon name="sparkling-line" size={14} />}
            onClick={event => {
              event.stopPropagation();
              onUseInAds(product);
            }}
          />
        </Tooltip>
        <Tooltip label={t('Edit product')}>
          <IconButton
            variant="plain"
            size="sm"
            className="om-asset-product-action"
            aria-label={t('Edit product')}
            icon={<RemixIcon name="edit-line" size={14} />}
            onClick={event => {
              event.stopPropagation();
              onEdit(product);
            }}
          />
        </Tooltip>
        {onDelete && (
          <Tooltip label={t('Delete product')}>
            <IconButton
              variant="plain"
              size="sm"
              className="om-asset-product-action"
              aria-label={t('Delete product')}
              disabled={deleting}
              icon={<RemixIcon name="delete-bin-line" size={14} />}
              onClick={event => {
                event.stopPropagation();
                onDelete(product);
              }}
            />
          </Tooltip>
        )}
      </div>
    </div>
  );
}

/** The Products category in Workspace Assets: add, browse, search, edit, delete, or reuse in Marketing Studio. */
export function ProductAssetsGrid({
  data,
  query,
  deletingId,
  onAdd,
  onEdit,
  onDelete,
  onUseInAds,
}: {
  data: MyProducts;
  query: string;
  deletingId?: string | null;
  onAdd: () => void;
  onEdit: (product: StudioProduct) => void;
  onDelete: (product: StudioProduct) => void;
  onUseInAds: (product: StudioProduct) => void;
}) {
  const { t } = useI18n();
  const shown = useMemo(
    () =>
      rankSearchResults(data.products, query, product => ({
        id: product.id,
        title: product.name,
        subtitle: product.url,
        description: product.description,
      })).map(result => result.item),
    [data.products, query],
  );

  if (data.error && !data.products.length) {
    return (
      <div className="om-empty">
        <RemixIcon name="error-warning-line" size={32} />
        <p>{t('Could not load products')}</p>
        <Button variant="ghost" className="om-button h-auto" onClick={data.retry}>
          {t('Retry')}
        </Button>
      </div>
    );
  }

  if (!data.products.length && !data.loading) {
    return (
      <div className="om-empty om-asset-empty">
        <RemixIcon name="box-3-line" size={40} />
        <h2 className="om-subtitle">{t('No products yet')}</h2>
        <p className="om-muted">{t('Products you upload in Marketing Studio or add here stay in your library for reuse.')}</p>
        <Button variant="ghost" className="om-button h-auto" data-primary onClick={onAdd}>
          <RemixIcon name="add-line" size={16} />
          {t('Add a product')}
        </Button>
      </div>
    );
  }

  if (query.trim() && !shown.length) {
    return (
      <div className="om-empty om-asset-empty">
        <RemixIcon name="search-line" size={40} />
        <h2 className="om-subtitle">{t('No matching products')}</h2>
      </div>
    );
  }

  return (
    <div className="om-asset-grid">
      {!query.trim() && (
        <Button
          variant="plain"
          className="om-asset-tile om-asset-product-add"
          data-product-library-add=""
          onClick={onAdd}
        >
          <span className="om-asset-preview om-media-surface om-asset-product-add-surface" data-kind="product">
            <span className="om-asset-product-add-icon" aria-hidden="true">
              <RemixIcon name="add-line" size={20} />
            </span>
          </span>
          <span className="om-asset-tile-caption">
            <strong>{t('Add a product')}</strong>
            <span className="om-muted">{t('Reuse across Marketing Studio')}</span>
          </span>
        </Button>
      )}
      {shown.map(product => (
        <ProductAssetTile
          key={product.id}
          product={product}
          deleting={deletingId === product.id}
          onEdit={onEdit}
          onDelete={onDelete}
          onUseInAds={onUseInAds}
        />
      ))}
    </div>
  );
}

/** The All category: one row of the newest saved products above the library, hidden when there are none. */
export function ProductAssetsRow({
  data,
  deletingId,
  onViewAll,
  onEdit,
  onDelete,
  onUseInAds,
}: {
  data: MyProducts;
  deletingId?: string | null;
  onViewAll: () => void;
  onEdit: (product: StudioProduct) => void;
  onDelete: (product: StudioProduct) => void;
  onUseInAds: (product: StudioProduct) => void;
}) {
  const { t } = useI18n();
  const row = useRef<HTMLDivElement>(null);
  const [columns, setColumns] = useState(estimateProductRowColumns);
  const visible = data.products.length > 0;

  useLayoutEffect(() => {
    const element = row.current;
    if (!element) return;
    const main = element.closest<HTMLElement>('.om-assets-main');
    const workspace = element.closest<HTMLElement>('.om-assets-host');
    const measure = () => {
      const mainWidth = main ? contentInlineSize(main) : 0;
      const galleryWidth = mainWidth > 0 ? mainWidth : Math.round(element.clientWidth);
      const workspaceWidth = workspace ? contentInlineSize(workspace) : 0;
      if (galleryWidth <= 0 && workspaceWidth <= 0) return;
      const next = resolveAssetGridLayout({
        galleryWidth,
        workspaceWidth,
        inAssetsMain: Boolean(main) || galleryWidth > 0,
        compact: false,
      }).columns;
      setColumns(prev => (prev === next ? prev : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (main && main !== element) observer.observe(main);
    if (workspace && workspace !== element && workspace !== main) observer.observe(workspace);
    return () => observer.disconnect();
  }, [visible]);

  if (!visible) return null;

  return (
    <section className="om-asset-games om-asset-products" aria-label={t('Products')}>
      <header className="om-asset-games-heading">
        <h2 className="om-subtitle">{t('Products')}</h2>
        <Button variant="plain" className="om-nav-item" data-compact onClick={onViewAll}>
          {t('View all')}
          <RemixIcon name="arrow-right-s-line" size={14} />
        </Button>
      </header>
      <div ref={row} className="om-asset-grid">
        {data.products.slice(0, columns).map(product => (
          <ProductAssetTile
            key={product.id}
            product={product}
            deleting={deletingId === product.id}
            onEdit={onEdit}
            onDelete={onDelete}
            onUseInAds={onUseInAds}
          />
        ))}
      </div>
    </section>
  );
}
