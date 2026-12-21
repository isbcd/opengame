import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { Menu, MenuGroup, MenuGroupLabel, MenuRadioGroup, MenuRadioItem, MenuSeparator } from '../components/ui/Menu';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { preloadWorkspacePage } from '../router/lazyPages';
import { assetKinds, useAssetSourceOptions, type AssetKind, type useAssetBrowser } from './AssetBrowser';
import { DESIGN_SCENARIO_FILTERS, type AssetLibraryViewMode, type AssetVisibilityFilter } from './StudioProjectsSection';

/**
 * Library toolbar (3 strictly orthogonal dimensions):
 * 1. Left: Primary Category Tabs (All | Design | Motion | Games | Images | Video | Audio)
 * 2. Right (Context-aware secondary filter ONLY):
 *    - Design tab: Design sub-type dropdown (+ visibility scope in team workspace)
 *    - Image / Video / Audio tabs: Source dropdown (All / AI generated / Local upload / Rendered export)
 *    - All / Motion / Games tabs: no redundant dropdown (visibility scope only in team workspace)
 * 3. Far Right: Fixed 3 utility controls (Select, Sort+View menu, Trash)
 */
export function AssetGalleryToolbar({
  browser,
  onKindChange,
  design = false,
  onDesign,
  designScenarioFilter = null,
  onDesignScenarioFilterChange,
  motion = false,
  onMotion,
  games = false,
  onGames,
  brandKits = false,
  onBrandKits,
  visibilityFilter = 'all',
  onVisibilityFilterChange,
  hideSearch = false,
  viewMode = 'grid',
  onViewModeChange,
  selecting = false,
  onToggleSelecting,
}: {
  browser: ReturnType<typeof useAssetBrowser>;
  onKindChange: (kind: AssetKind) => void;
  design?: boolean;
  onDesign?: () => void;
  designScenarioFilter?: string | null;
  onDesignScenarioFilterChange?: (next: string | null) => void;
  motion?: boolean;
  onMotion?: () => void;
  /** The Games category (games made in Game Studio) is shown when onGames is provided. */
  games?: boolean;
  onGames?: () => void;
  /** The Brand Kit category is shown when onBrandKits is provided. */
  brandKits?: boolean;
  onBrandKits?: () => void;
  visibilityFilter?: AssetVisibilityFilter;
  onVisibilityFilterChange?: (next: AssetVisibilityFilter) => void;
  hideSearch?: boolean;
  viewMode?: AssetLibraryViewMode;
  onViewModeChange?: (next: AssetLibraryViewMode) => void;
  selecting?: boolean;
  onToggleSelecting?: () => void;
}) {
  const { t, locale } = useI18n();
  const isZh = (locale ?? '').toLowerCase().startsWith('zh');
  const { kind, query, setQuery, submitQuery, source, setSource, sort, setSort } = browser;
  const sources = useAssetSourceOptions().filter(item => item.value !== 'game');
  const sorts = [
    { value: 'newest', label: isZh ? '最近更新' : t('Newest') },
    { value: 'oldest', label: isZh ? '最早更新' : t('Oldest first') },
    { value: 'name', label: isZh ? '名称' : t('Name') },
  ];
  const inExternalSection = design || motion || games || brandKits;
  const isMediaKindTab = !inExternalSection && (kind === 'image' || kind === 'video' || kind === 'audio');
  const allKindItem = assetKinds.find(item => item.id === 'all');
  const mediaKindItems = assetKinds.filter(item => item.id !== 'all');
  const activeDesignSubLabel = designScenarioFilter
    ? (DESIGN_SCENARIO_FILTERS.find(item => item.scenario === designScenarioFilter)?.[isZh ? 'zh' : 'en'] ?? (isZh ? '全部设计' : 'All design'))
    : (isZh ? '全部设计' : 'All design');
  const searchPlaceholder = design
    ? (isZh ? '搜索设计项目' : 'Search design projects')
    : motion
      ? (isZh ? '搜索 Motion 项目' : 'Search Motion projects')
      : games
        ? t('Search games')
        : t('Search library assets');

  return <div className="om-asset-gallery-toolbar">
    <div className="om-asset-gallery-browse">
      <nav className="om-asset-tabs" aria-label={t('Asset types')}>
        {allKindItem && (
          <Button
            variant="plain"
            key={allKindItem.id}
            className="om-nav-item"
            aria-current={kind === 'all' && !inExternalSection ? 'page' : undefined}
            onClick={() => onKindChange('all')}
          >
            {t('All')}
          </Button>
        )}
        {onDesign && (
          <Button
            variant="plain"
            className="om-nav-item"
            aria-current={design ? 'page' : undefined}
            onClick={onDesign}
          >
            {isZh ? '设计' : 'Design'}
          </Button>
        )}
        {onMotion && (
          <Button
            variant="plain"
            className="om-nav-item"
            aria-current={motion ? 'page' : undefined}
            onClick={onMotion}
          >
            Motion
          </Button>
        )}
        {onGames && (
          <Button
            variant="plain"
            className="om-nav-item"
            aria-current={games ? 'page' : undefined}
            onClick={onGames}
          >
            {t('Games')}
          </Button>
        )}
        {mediaKindItems.map(item => (
          <Button
            variant="plain"
            key={item.id}
            className="om-nav-item"
            aria-current={kind === item.id && !inExternalSection ? 'page' : undefined}
            onClick={() => onKindChange(item.id)}
          >
            {t(item.label)}
          </Button>
        ))}
        {onBrandKits && (
          <Button
            variant="plain"
            className="om-nav-item"
            aria-current={brandKits ? 'page' : undefined}
            onPointerEnter={() => preloadWorkspacePage('brandKit')}
            onFocus={() => preloadWorkspacePage('brandKit')}
            onClick={onBrandKits}
          >
            {t('Brand Kit')}
          </Button>
        )}
      </nav>
    </div>
    <div className="om-asset-gallery-tools">
      {!hideSearch && (
        <label className="om-field om-asset-search"><RemixIcon name="search-line" size={16} /><input
          type="search"
          aria-label={searchPlaceholder}
          placeholder={searchPlaceholder}
          value={query}
          onChange={event => setQuery(event.currentTarget.value)}
          onBlur={event => setQuery(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              if (inExternalSection) setQuery(event.currentTarget.value);
              else submitQuery(event.currentTarget.value);
            }
          }}
          maxLength={200}
        /></label>
      )}
      {design && onDesignScenarioFilterChange && (
        <Menu
          modal={false}
          align="end"
          aria-label={isZh ? '设计子类型' : 'Design type'}
          trigger={
            <Button variant="secondary" size="md" className="om-asset-type-filter-btn">
              {activeDesignSubLabel}
              <RemixIcon name="arrow-down-s-line" size={14} />
            </Button>
          }
        >
          <MenuRadioGroup
            value={designScenarioFilter ?? 'all'}
            onValueChange={value => onDesignScenarioFilterChange(value === 'all' ? null : String(value))}
          >
            <MenuRadioItem value="all" closeOnClick>{isZh ? '全部设计' : 'All design'}</MenuRadioItem>
            {DESIGN_SCENARIO_FILTERS.map(item => (
              <MenuRadioItem key={item.value} value={item.scenario} closeOnClick>
                {isZh ? item.zh : item.en}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </Menu>
      )}
      {isMediaKindTab && (
        <Menu
          modal={false}
          align="end"
          aria-label={t('Source')}
          trigger={
            <Button variant="secondary" size="md" className="om-asset-type-filter-btn" aria-label={t('Source')}>
              {sources.find(item => item.value === source)?.label ?? sources[0]?.label}
              <RemixIcon name="arrow-down-s-line" size={14} />
            </Button>
          }
        >
          <MenuRadioGroup value={source} onValueChange={value => setSource(String(value))}>
            {sources.map(item => <MenuRadioItem key={item.value} value={item.value} closeOnClick>{item.label}</MenuRadioItem>)}
          </MenuRadioGroup>
        </Menu>
      )}
      {onVisibilityFilterChange && !brandKits && (
        <Menu
          modal={false}
          align="end"
          aria-label={isZh ? '可见范围' : 'Visibility'}
          trigger={
            <Button variant="ghost" size="md" className="om-asset-type-filter-btn">
              {visibilityFilter === 'team'
                ? (isZh ? '团队共享' : 'Team')
                : visibilityFilter === 'private'
                  ? (isZh ? '个人私有' : 'Private')
                  : (isZh ? '全部范围' : 'All scope')}
              <RemixIcon name="arrow-down-s-line" size={14} />
            </Button>
          }
        >
          <MenuRadioGroup value={visibilityFilter} onValueChange={value => onVisibilityFilterChange(value as AssetVisibilityFilter)}>
            <MenuRadioItem value="all" closeOnClick>{isZh ? '全部范围' : 'All'}</MenuRadioItem>
            <MenuRadioItem value="private" closeOnClick>{isZh ? '个人私有' : 'Private'}</MenuRadioItem>
            <MenuRadioItem value="team" closeOnClick>{isZh ? '团队共享' : 'Team shared'}</MenuRadioItem>
          </MenuRadioGroup>
        </Menu>
      )}
      {onToggleSelecting && !inExternalSection && (
        <Button
          size="md"
          variant={selecting ? 'secondary' : 'ghost'}
          className="om-asset-toolbar-select-btn"
          aria-pressed={selecting}
          icon={<RemixIcon name="checkbox-circle-line" size={15} />}
          onClick={onToggleSelecting}
        >
          {isZh ? '多选' : 'Select'}
        </Button>
      )}
      {!brandKits && (
        <Menu
          modal={false}
          align="end"
          aria-label={t('Sort')}
          className="om-selection-panel om-menu-panel"
          trigger={
            <IconButton
              size="md"
              variant="ghost"
              aria-label={t('Sort')}
              icon={<RemixIcon name="more-2-line" size={16} />}
            />
          }
        >
          <MenuGroup>
            <MenuGroupLabel>{isZh ? '项目排序' : t('Sort')}</MenuGroupLabel>
            <MenuRadioGroup value={sort} onValueChange={value => setSort(String(value))}>
              {sorts.map(item => (
                <MenuRadioItem key={item.value} value={item.value} closeOnClick>
                  {item.label}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuGroup>
          {onViewModeChange && (
            <>
              <MenuSeparator />
              <MenuGroup>
                <MenuGroupLabel>{isZh ? '视图模式' : 'View'}</MenuGroupLabel>
                <MenuRadioGroup value={viewMode} onValueChange={value => onViewModeChange(value as AssetLibraryViewMode)}>
                  <MenuRadioItem value="grid" closeOnClick>
                    <span className="om-menu-label"><RemixIcon name="layout-grid-line" size={15} />{isZh ? '网格视图' : 'Grid view'}</span>
                  </MenuRadioItem>
                  <MenuRadioItem value="list" closeOnClick>
                    <span className="om-menu-label"><RemixIcon name="menu-line" size={15} />{isZh ? '列表视图' : 'List view'}</span>
                  </MenuRadioItem>
                </MenuRadioGroup>
              </MenuGroup>
            </>
          )}
        </Menu>
      )}
      <Button
        size="md"
        variant={kind === 'trash' && !inExternalSection ? 'secondary' : 'ghost'}
        className="om-asset-trash-btn"
        aria-label={t('Trash')}
        aria-pressed={kind === 'trash' && !inExternalSection}
        icon={<RemixIcon name="delete-bin-line" size={15} />}
        onClick={() => onKindChange('trash')}
      >
        {t('Trash')}
      </Button>
    </div>
    {(query || (source !== 'all' && !inExternalSection) || (design && Boolean(designScenarioFilter))) && (
      <div className="om-asset-gallery-clear">
        <Button
          variant="plain"
          className="om-nav-item"
          onClick={() => {
            setQuery('');
            setSource('all');
            if (onDesignScenarioFilterChange) onDesignScenarioFilterChange(null);
          }}
        >
          {t('Clear filters')}
        </Button>
      </div>
    )}
  </div>;
}
