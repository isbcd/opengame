import { Button } from 'open-design-ui/button';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DesignProject } from '../../../shared/design-project';
import { rankSearchResults } from '../../../shared/fuzzy-search';
import { designClient } from '../design/designClient';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { Skeleton } from '../components/ui/Skeleton';
import { isKnownCloudGuest } from '../utils/cloudRuntime';
import { initializeWorkspaceHistory, workspaceHistoryIndex, writeWorkspaceHistory } from '../utils/workspaceHistory';
import { workspacePageHref } from './workspacePageRouting';
import { projectHref } from './workspaceRouting';
import { motionApi, type ProjectCatalog, type SavedProject } from './useWorkspace';
import './assets.css';
import './studioProjects.css';

export type AssetLibraryViewMode = 'grid' | 'list';
export type AssetVisibilityFilter = 'all' | 'private' | 'team';

export type AssetTypeFilter =
  | 'all'
  | 'prototype'
  | 'deck'
  | 'document'
  | 'website'
  | 'artifact'
  | 'webgl'
  | 'design-system'
  | 'motion'
  | 'game'
  | 'image'
  | 'video'
  | 'audio';

export const DESIGN_SCENARIO_FILTERS: ReadonlyArray<{
  value: Exclude<AssetTypeFilter, 'all' | 'motion' | 'game' | 'image' | 'video' | 'audio'>;
  scenario: string;
  zh: string;
  en: string;
}> = [
  { value: 'prototype', scenario: 'prototype', zh: '原型', en: 'Prototype' },
  { value: 'deck', scenario: 'deck', zh: '幻灯片', en: 'Deck' },
  { value: 'document', scenario: 'document', zh: '文档', en: 'Document' },
  { value: 'website', scenario: 'web-clone', zh: '网站复刻', en: 'Website clone' },
  { value: 'artifact', scenario: 'live-artifact', zh: '实时产物', en: 'Live artifact' },
  { value: 'webgl', scenario: 'webgl', zh: 'WebGL', en: 'WebGL' },
  { value: 'design-system', scenario: 'design-system', zh: '设计体系', en: 'Design system' },
];

export function designScenarioLabel(scenario: string | undefined, isZh: boolean): string {
  const match = DESIGN_SCENARIO_FILTERS.find(item => item.scenario === scenario || item.value === scenario);
  if (match) return isZh ? match.zh : match.en;
  if (scenario === 'mobile') return isZh ? '移动应用' : 'Mobile app';
  if (scenario === 'image') return isZh ? '图像设计' : 'Image design';
  if (scenario === 'dashboard') return isZh ? '数据看板' : 'Dashboard';
  return isZh ? '设计' : 'Design';
}

export function formatRelativeTime(timestamp: number | string | undefined, isZh: boolean): string {
  if (timestamp == null) return '';
  const ms = typeof timestamp === 'number' ? timestamp : Date.parse(timestamp);
  // Ignore non-wall-clock / sentinel timestamps before 2000-01-01.
  if (!Number.isFinite(ms) || ms < 946684800000) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return isZh ? '刚刚' : 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return isZh ? `${diffMin}分钟前` : `${diffMin}m ago`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return isZh ? `${diffHour}小时前` : `${diffHour}h ago`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return isZh ? `${diffDay}天前` : `${diffDay}d ago`;
  const diffMonth = Math.floor(diffDay / 30);
  if (diffMonth < 12) return isZh ? `${diffMonth}个月前` : `${diffMonth}mo ago`;
  const diffYear = Math.floor(diffDay / 365);
  return isZh ? `${diffYear}年前` : `${diffYear}y ago`;
}

export function openDesignProject(id: string) {
  const target = new URL(workspacePageHref(location.href, { designScene: 'projects', designProject: id, assets: false }), location.href);
  initializeWorkspaceHistory();
  const index = workspaceHistoryIndex();
  writeWorkspaceHistory(target, false, { page: index === null ? null : { href: location.href, index }, settings: null });
}

export function openMotionProject(id: string) {
  const target = new URL(projectHref(id), location.href);
  initializeWorkspaceHistory();
  const index = workspaceHistoryIndex();
  writeWorkspaceHistory(target, false, { page: index === null ? null : { href: location.href, index }, settings: null });
}

export type MyDesignProjects = { projects: DesignProject[] | null; error: boolean; retry: () => void };

export function openDesignStudioHome() {
  const target = new URL('/design', location.href);
  initializeWorkspaceHistory();
  const index = workspaceHistoryIndex();
  writeWorkspaceHistory(target, false, { page: index === null ? null : { href: location.href, index }, settings: null });
}

export function openMotionStudioHome() {
  const target = new URL('/studios/motion', location.href);
  initializeWorkspaceHistory();
  const index = workspaceHistoryIndex();
  writeWorkspaceHistory(target, false, { page: index === null ? null : { href: location.href, index }, settings: null });
}

export function useMyDesignProjects(active: boolean): MyDesignProjects {
  const [projects, setProjects] = useState<DesignProject[] | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!active) return;
    if (isKnownCloudGuest()) {
      setProjects([]);
      setError(false);
      return;
    }
    let cancelled = false;
    void designClient.listProjects()
      .then(res => {
        if (cancelled) return;
        setProjects(Array.isArray(res.projects) ? res.projects : []);
        setError(false);
      })
      .catch(() => {
        if (cancelled) return;
        setError(true);
      });
    return () => { cancelled = true; };
  }, [active, attempt]);
  return { projects, error, retry: useCallback(() => { setError(false); setAttempt(v => v + 1); }, []) };
}

export type MyMotionProjects = { projects: SavedProject[] | null; error: boolean; retry: () => void };

export function useMyMotionProjects(active: boolean): MyMotionProjects {
  const [projects, setProjects] = useState<SavedProject[] | null>(null);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!active) return;
    if (isKnownCloudGuest()) {
      setProjects([]);
      setError(false);
      return;
    }
    let cancelled = false;
    void motionApi<ProjectCatalog>('/projects', { suppressAuthRecovery: true })
      .then(data => {
        if (cancelled) return;
        const list = (Array.isArray(data?.projects) ? data.projects : []).filter(item => !item.trashedAt);
        setProjects(list);
        setError(false);
      })
      .catch(() => {
        if (cancelled) return;
        setError(true);
      });
    return () => { cancelled = true; };
  }, [active, attempt]);
  return { projects, error, retry: useCallback(() => { setError(false); setAttempt(v => v + 1); }, []) };
}

function ProjectSkeletonGrid() {
  return (
    <div className="om-asset-grid" aria-busy="true">
      {Array.from({ length: 6 }, (_, idx) => (
        <div key={idx} className="om-asset-tile om-card om-asset-skeleton-tile" aria-hidden="true">
          <div className="om-asset-open">
            <span className="om-asset-preview om-media-surface">
              <Skeleton className="om-asset-poster-skeleton" />
            </span>
            <span className="om-asset-tile-caption">
              <Skeleton className="om-asset-skeleton-line" style={{ width: '72%' }} />
              <Skeleton className="om-asset-skeleton-subline" style={{ width: '48%' }} />
            </span>
          </div>
        </div>
      ))}
    </div>
  );
}

export function DesignProjectsGrid({
  data,
  query,
  scenarioFilter,
  visibilityFilter = 'all',
  isTeamWorkspace = false,
  sort,
  viewMode,
}: {
  data: MyDesignProjects;
  query: string;
  scenarioFilter: string | null;
  visibilityFilter?: AssetVisibilityFilter;
  isTeamWorkspace?: boolean;
  sort: string;
  viewMode: AssetLibraryViewMode;
}) {
  const { locale } = useI18n();
  const isZh = (locale ?? '').toLowerCase().startsWith('zh');
  const shown = useMemo(() => {
    const base = (data.projects ?? []).filter(project => {
      const scenarioOk = !scenarioFilter
        || project.scenario === scenarioFilter
        || (scenarioFilter === 'design-system' && Boolean(project.designSystemId));
      if (!scenarioOk) return false;
      if (visibilityFilter === 'all') return true;
      const vis = (project as DesignProject & { visibility?: string }).visibility;
      if (visibilityFilter === 'team') return vis === 'team';
      return vis !== 'team';
    });
    const filtered: DesignProject[] = query.trim()
      ? rankSearchResults(base, query, project => ({
          id: project.id,
          title: project.title,
          subtitle: designScenarioLabel(project.scenario, isZh),
          tags: [project.scenario],
        })).map(entry => entry.item)
      : base;
    return [...filtered].sort((a, b) => {
      if (sort === 'name') return a.title.localeCompare(b.title);
      if (sort === 'oldest') return (a.updatedAt ?? a.createdAt ?? 0) - (b.updatedAt ?? b.createdAt ?? 0);
      return (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0);
    });
  }, [data.projects, scenarioFilter, visibilityFilter, query, sort, isZh]);

  if (data.error && !data.projects) {
    return (
      <div className="om-asset-empty">
        <p>{isZh ? '加载设计项目失败' : 'Could not load design projects'}</p>
        <Button variant="secondary" onClick={data.retry}>{isZh ? '重试' : 'Retry'}</Button>
      </div>
    );
  }
  if (!data.projects) return <ProjectSkeletonGrid />;
  if (shown.length === 0) {
    return (
      <div className="om-empty om-asset-empty">
        <RemixIcon name="layout-2-line" size={36} />
        <h2 className="om-subtitle">{query.trim() ? (isZh ? '未找到匹配的设计项目' : 'No matching design projects') : (isZh ? '还没有设计项目' : 'No design projects yet')}</h2>
        {!query.trim() && (
          <Button variant="primary" onClick={openDesignStudioHome}>
            {isZh ? '去设计工作室创作' : 'Create in Design Studio'}
          </Button>
        )}
      </div>
    );
  }

  if (viewMode === 'list') {
    return (
      <div className="om-asset-list" role="list" aria-label={isZh ? '设计项目列表' : 'Design projects'}>
        {shown.map(project => {
          const timeLabel = formatRelativeTime(project.updatedAt ?? project.createdAt, isZh);
          const typeLabel = designScenarioLabel(project.scenario, isZh);
          const isTeamItem = (project as DesignProject & { visibility?: string }).visibility === 'team';
          return (
            <div key={project.id} className="om-asset-list-row om-card" role="listitem">
              <Button variant="plain" className="om-nav-item om-asset-list-open" onClick={() => openDesignProject(project.id)}>
                <span className="om-asset-list-thumb om-media-surface">
                  <RemixIcon name="layout-2-line" size={18} />
                </span>
                <span className="om-asset-list-main">
                  <strong title={project.title}>{project.title}</strong>
                  <span className="om-muted">{timeLabel || (isZh ? '设计项目' : 'Design project')}</span>
                </span>
                {isTeamWorkspace && (
                  <span className="om-asset-visibility-pill">
                    <RemixIcon name={isTeamItem ? 'group-line' : 'lock-line'} size={12} />
                    {isTeamItem ? (isZh ? '团队' : 'Team') : (isZh ? '私有' : 'Private')}
                  </span>
                )}
                <span className="om-asset-type-pill">{`# ${typeLabel}`}</span>
              </Button>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="om-asset-grid" aria-label={isZh ? '设计项目' : 'Design projects'}>
      {shown.map(project => {
        const timeLabel = formatRelativeTime(project.updatedAt ?? project.createdAt, isZh);
        const typeLabel = designScenarioLabel(project.scenario, isZh);
        const isTeamItem = (project as DesignProject & { visibility?: string }).visibility === 'team';
        return (
          <div key={project.id} className="om-asset-tile om-card">
            <Button variant="plain" className="om-nav-item om-asset-open" onClick={() => openDesignProject(project.id)}>
              <span className="om-asset-preview om-media-surface" data-kind="design">
                <RemixIcon name="layout-2-line" size={30} />
              </span>
              <span className="om-asset-tile-caption">
                <strong title={project.title}>{project.title}</strong>
                <span className="om-muted">{`${isZh ? '设计工作室' : 'Design Studio'}${timeLabel ? ` · ${timeLabel}` : ''}`}</span>
                <span className="om-asset-tile-meta">
                  <span className="om-asset-type-pill">{`# ${typeLabel}`}</span>
                  {isTeamWorkspace && (
                    <span className="om-asset-visibility-pill">
                      <RemixIcon name={isTeamItem ? 'group-line' : 'lock-line'} size={11} />
                      {isTeamItem ? (isZh ? '团队' : 'Team') : (isZh ? '私有' : 'Private')}
                    </span>
                  )}
                </span>
              </span>
            </Button>
          </div>
        );
      })}
    </div>
  );
}

export function useTrashedDesignProjects(active: boolean) {
  const [projects, setProjects] = useState<DesignProject[]>([]);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!active || isKnownCloudGuest()) {
      setProjects([]);
      return;
    }
    let cancelled = false;
    void designClient.listProjects({ trashed: true })
      .then(res => {
        if (!cancelled) setProjects(Array.isArray(res.projects) ? res.projects : []);
      })
      .catch(() => {
        // Silent fallback so Design trash errors never block the main Assets trash list.
        if (!cancelled) setProjects([]);
      });
    return () => { cancelled = true; };
  }, [active, attempt]);
  return {
    projects,
    refresh: useCallback(() => setAttempt(v => v + 1), []),
  };
}

export function TrashedDesignProjectsSection({
  projects,
  readOnly = false,
  onRestore,
  onDeletePermanently,
}: {
  projects: DesignProject[];
  readOnly?: boolean;
  onRestore: (project: DesignProject) => void;
  onDeletePermanently: (project: DesignProject) => void;
}) {
  const { locale } = useI18n();
  const isZh = (locale ?? '').toLowerCase().startsWith('zh');
  if (!projects.length) return null;
  return (
    <section className="om-trashed-design-section" aria-label={isZh ? '已删除的设计项目' : 'Deleted design projects'}>
      <h2 className="om-subtitle">{isZh ? `已删除的设计项目 (${projects.length})` : `Deleted design projects (${projects.length})`}</h2>
      <div className="om-asset-list" role="list">
        {projects.map(project => {
          const timeLabel = formatRelativeTime(project.trashedAt ?? project.updatedAt ?? project.createdAt, isZh);
          const typeLabel = designScenarioLabel(project.scenario, isZh);
          return (
            <div key={project.id} className="om-asset-list-row om-card" role="listitem">
              <div className="om-asset-list-open">
                <span className="om-asset-list-thumb om-media-surface">
                  <RemixIcon name="layout-2-line" size={18} />
                </span>
                <span className="om-asset-list-main">
                  <strong title={project.title}>{project.title}</strong>
                  <span className="om-muted">{`${isZh ? '设计工作室' : 'Design Studio'}${timeLabel ? ` · ${timeLabel}` : ''}`}</span>
                </span>
                <span className="om-asset-type-pill">{`# ${typeLabel}`}</span>
              </div>
              {!readOnly && (
                <div className="om-trashed-design-actions">
                  <Button size="sm" variant="secondary" onClick={() => onRestore(project)}>
                    <RemixIcon name="arrow-go-back-line" size={14} />
                    {isZh ? '恢复' : 'Restore'}
                  </Button>
                  <Button size="sm" variant="danger" onClick={() => onDeletePermanently(project)}>
                    <RemixIcon name="delete-bin-line" size={14} />
                    {isZh ? '彻底删除' : 'Delete permanently'}
                  </Button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function MotionProjectsRow({
  data,
  onViewAll,
}: {
  data: MyMotionProjects;
  onViewAll: () => void;
}) {
  const { t, locale } = useI18n();
  const isZh = (locale ?? '').toLowerCase().startsWith('zh');
  const items = useMemo(
    () => [...(data.projects ?? [])]
      .sort((a, b) => (b.openedAt ?? b.createdAt ?? 0) - (a.openedAt ?? a.createdAt ?? 0))
      .slice(0, 5),
    [data.projects],
  );
  if (!items.length) return null;
  const heading = isZh ? 'Motion 项目' : 'Motion projects';
  const badge = isZh ? '# Motion 动效' : '# Motion';
  return (
    <section className="om-asset-games" aria-label={heading}>
      <header className="om-asset-games-heading">
        <h2 className="om-subtitle">{heading}</h2>
        <Button variant="plain" className="om-nav-item" data-compact onClick={onViewAll}>
          {t('View all')}
          <RemixIcon name="arrow-right-s-line" size={14} />
        </Button>
      </header>
      <div className="om-asset-grid">
        {items.map(project => {
          const timeLabel = formatRelativeTime(project.openedAt ?? project.createdAt, isZh);
          return (
            <div key={project.id} className="om-asset-tile om-card">
              <Button variant="plain" className="om-nav-item om-asset-open" onClick={() => openMotionProject(project.id)}>
                <span className="om-asset-preview om-media-surface" data-kind="motion">
                  <RemixIcon name="film-line" size={30} />
                </span>
                <span className="om-asset-tile-caption">
                  <strong title={project.title}>{project.title}</strong>
                  <span className="om-muted">{`Motion Studio${timeLabel ? ` · ${timeLabel}` : ''}`}</span>
                  <span className="om-asset-tile-meta">
                    <span className="om-asset-type-pill">{badge}</span>
                  </span>
                </span>
              </Button>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function DesignProjectsRow({
  data,
  isTeamWorkspace = false,
  onViewAll,
}: {
  data: MyDesignProjects;
  isTeamWorkspace?: boolean;
  onViewAll: () => void;
}) {
  const { t, locale } = useI18n();
  const isZh = (locale ?? '').toLowerCase().startsWith('zh');
  const items = useMemo(
    () => [...(data.projects ?? [])]
      .sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0))
      .slice(0, 5),
    [data.projects],
  );
  if (!items.length) return null;
  const heading = isZh ? '设计项目' : 'Design projects';
  return (
    <section className="om-asset-games" aria-label={heading}>
      <header className="om-asset-games-heading">
        <h2 className="om-subtitle">{heading}</h2>
        <Button variant="plain" className="om-nav-item" data-compact onClick={onViewAll}>
          {t('View all')}
          <RemixIcon name="arrow-right-s-line" size={14} />
        </Button>
      </header>
      <div className="om-asset-grid">
        {items.map(project => {
          const timeLabel = formatRelativeTime(project.updatedAt ?? project.createdAt, isZh);
          const typeLabel = designScenarioLabel(project.scenario, isZh);
          const isTeamItem = (project as DesignProject & { visibility?: string }).visibility === 'team';
          return (
            <div key={project.id} className="om-asset-tile om-card">
              <Button variant="plain" className="om-nav-item om-asset-open" onClick={() => openDesignProject(project.id)}>
                <span className="om-asset-preview om-media-surface" data-kind="design">
                  <RemixIcon name="layout-2-line" size={30} />
                </span>
                <span className="om-asset-tile-caption">
                  <strong title={project.title}>{project.title}</strong>
                  <span className="om-muted">{`${isZh ? '设计工作室' : 'Design Studio'}${timeLabel ? ` · ${timeLabel}` : ''}`}</span>
                  <span className="om-asset-tile-meta">
                    <span className="om-asset-type-pill">{`# ${typeLabel}`}</span>
                    {isTeamWorkspace && (
                      <span className="om-asset-visibility-pill">
                        <RemixIcon name={isTeamItem ? 'group-line' : 'lock-line'} size={11} />
                        {isTeamItem ? (isZh ? '团队' : 'Team') : (isZh ? '私有' : 'Private')}
                      </span>
                    )}
                  </span>
                </span>
              </Button>
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function MotionProjectsGrid({
  data,
  query,
  sort,
  viewMode,
}: {
  data: MyMotionProjects;
  query: string;
  sort: string;
  viewMode: AssetLibraryViewMode;
}) {
  const { locale } = useI18n();
  const isZh = (locale ?? '').toLowerCase().startsWith('zh');
  const shown = useMemo(() => {
    const base = data.projects ?? [];
    const filtered: SavedProject[] = query.trim()
      ? rankSearchResults(base, query, project => ({
          id: project.id,
          title: project.title,
          subtitle: isZh ? 'Motion 动效' : 'Motion',
        })).map(entry => entry.item)
      : base;
    return [...filtered].sort((a, b) => {
      if (sort === 'name') return a.title.localeCompare(b.title);
      if (sort === 'oldest') return (a.openedAt ?? a.createdAt ?? 0) - (b.openedAt ?? b.createdAt ?? 0);
      return (b.openedAt ?? b.createdAt ?? 0) - (a.openedAt ?? a.createdAt ?? 0);
    });
  }, [data.projects, query, sort, isZh]);

  if (data.error && !data.projects) {
    return (
      <div className="om-asset-empty">
        <p>{isZh ? '加载 Motion 项目失败' : 'Could not load Motion projects'}</p>
        <Button variant="secondary" onClick={data.retry}>{isZh ? '重试' : 'Retry'}</Button>
      </div>
    );
  }
  if (!data.projects) return <ProjectSkeletonGrid />;
  if (shown.length === 0) {
    return (
      <div className="om-empty om-asset-empty">
        <RemixIcon name="film-line" size={36} />
        <h2 className="om-subtitle">{query.trim() ? (isZh ? '未找到匹配的 Motion 项目' : 'No matching Motion projects') : (isZh ? '还没有 Motion 项目' : 'No Motion projects yet')}</h2>
        {!query.trim() && (
          <Button variant="primary" onClick={openMotionStudioHome}>
            {isZh ? '去 Motion 工作室创作' : 'Create in Motion Studio'}
          </Button>
        )}
      </div>
    );
  }

  const badge = isZh ? '# Motion 动效' : '# Motion';
  if (viewMode === 'list') {
    return (
      <div className="om-asset-list" role="list" aria-label={isZh ? 'Motion 项目列表' : 'Motion projects'}>
        {shown.map(project => {
          const timeLabel = formatRelativeTime(project.openedAt ?? project.createdAt, isZh);
          return (
            <div key={project.id} className="om-asset-list-row om-card" role="listitem">
              <Button variant="plain" className="om-nav-item om-asset-list-open" onClick={() => openMotionProject(project.id)}>
                <span className="om-asset-list-thumb om-media-surface">
                  <RemixIcon name="film-line" size={18} />
                </span>
                <span className="om-asset-list-main">
                  <strong title={project.title}>{project.title}</strong>
                  <span className="om-muted">{timeLabel || (isZh ? 'Motion 项目' : 'Motion project')}</span>
                </span>
                <span className="om-asset-type-pill">{badge}</span>
              </Button>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="om-asset-grid" aria-label={isZh ? 'Motion 项目' : 'Motion projects'}>
      {shown.map(project => {
        const timeLabel = formatRelativeTime(project.openedAt ?? project.createdAt, isZh);
        return (
          <div key={project.id} className="om-asset-tile om-card">
            <Button variant="plain" className="om-nav-item om-asset-open" onClick={() => openMotionProject(project.id)}>
              <span className="om-asset-preview om-media-surface" data-kind="motion">
                <RemixIcon name="film-line" size={30} />
              </span>
              <span className="om-asset-tile-caption">
                <strong title={project.title}>{project.title}</strong>
                <span className="om-muted">{`Motion Studio${timeLabel ? ` · ${timeLabel}` : ''}`}</span>
                <span className="om-asset-tile-meta">
                  <span className="om-asset-type-pill">{badge}</span>
                </span>
              </span>
            </Button>
          </div>
        );
      })}
    </div>
  );
}
