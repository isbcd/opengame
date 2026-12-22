// The hosted frame loads the app without the Next layout.
import 'open-design-ui-tabs/styles.css';
import { ChevronDown, Ellipsis, Maximize, Minimize, NotebookPen, RefreshCw } from '../../shims/lucide-icons';
import { Dropdown, DropdownContent, DropdownItem, DropdownTrigger } from 'open-design-ui-tabs';
import { Button } from 'open-design-ui-tabs/button';
import { Divider } from 'open-design-ui-tabs/divider';
import {
  RiArrowLeftLine, RiChatNewLine, RiCodeLine, RiDownloadLine, RiEyeLine,
  RiFileCodeLine, RiFileTextLine, RiHistoryLine, RiImageLine, RiPencilLine,
  RiShareLine, RiSidebarFoldLine, RiSidebarUnfoldLine,
} from 'open-design-ui-tabs/icons';
import { Tabs, TabsList, TabsTrigger } from 'open-design-ui-tabs/tabs';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { PresenceBar } from '../../collab/PresenceBar';
import { CloudProjectActions } from '../../collab/CloudProjectActions';
import { cloudProjectAccess } from '../../collab/cloud-project';
import { getCloudCommentStreamCopy } from '../../comments/cloud-comments-copy';
import { useI18n } from '../../i18n';
import { navigate } from '../../router';
import { CloudForkAction } from '../AppChromeHeader';
import type { CloudEditorProps } from '../FileViewer';
import { CloudPilotSlot } from './CloudPilot';
import { CloudTooltip } from './CloudTooltip';
import { getCloudVisualEditCopy } from './visual-edit-copy';
import styles from './CloudEditor.module.css';

export type CloudPanel = 'versions' | 'share' | 'export' | 'inspect' | 'comments' | 'notes';

type StudioProps = Pick<CloudEditorProps, 'cloud' | 'state' | 'comments' | 'source' | 'onSourceChange' | 'onReload'> & {
  onFilesOpenChange: (open: boolean) => void;
  companion: boolean;
  embedded: boolean;
  theme?: 'dark' | 'light';
  onToggleFullscreen?: () => void;
  onSelectFile: (path: string) => void | boolean;
  manifest: CloudEditorProps['cloud']['project']['filesManifest'];
  path?: string;
  panel?: CloudPanel;
  toggle: (panel: CloudPanel) => void;
  annotate: boolean;
  onAnnotate?: () => void;
  dirty: boolean;
  pending: boolean;
  revoked: boolean;
  historical: boolean;
  versionBadge?: string;
  notices: ReactNode;
  children: ReactNode;
};

const compact = '(max-width: 900px)';

export function CloudStudio({
  onFilesOpenChange, companion, embedded, theme, onToggleFullscreen, onReload, cloud, state, comments, source, onSourceChange, onSelectFile, manifest, path, panel, toggle,
  annotate, onAnnotate, dirty, pending, revoked, historical, versionBadge, notices, children,
}: StudioProps) {
  const { t, locale } = useI18n();
  const { project, client, onForkSuccess } = cloud;
  const access = cloudProjectAccess(project);
  const archived = project.projectMode === 'archived';
  const fileId = useId();
  const headerRef = useRef<HTMLElement | null>(null);
  const [headerWidth, setHeaderWidth] = useState(0);
  const [filesOpen, setFilesOpen] = useState(!embedded);
  useEffect(() => {
    if (!embedded) {
      setHeaderWidth(0);
      return;
    }
    const el = headerRef.current;
    if (!el) return;
    const measure = () => {
      const width = Math.round(el.getBoundingClientRect().width || el.clientWidth || 0);
      setHeaderWidth(prev => (prev === width ? prev : width));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [embedded]);
  useEffect(() => { onFilesOpenChange(embedded && filesOpen); }, [onFilesOpenChange, embedded, filesOpen]);
  useEffect(() => {
    if (embedded && panel) setFilesOpen(false);
  }, [embedded, panel]);
  useEffect(() => {
    if (embedded) { setFilesOpen(false); return; }
    setFilesOpen(true);
    const media = window.matchMedia?.(compact);
    if (!media) return;
    const sync = () => setFilesOpen(!media.matches);
    sync();
    media.addEventListener?.('change', sync);
    return () => media.removeEventListener?.('change', sync);
  }, [embedded]);
  function closeDrawer() {
    if (embedded || window.matchMedia?.(compact).matches) setFilesOpen(false);
  }

  const filesLabel = t('settings.skillsFiles');
  const edit = getCloudVisualEditCopy(locale).title;
  const mark = getCloudCommentStreamCopy(locale).annotate;
  const back = t('project.backToProjects');
  const share = t('common.share');
  const compactHeader = embedded && headerWidth > 0 && headerWidth < 880;
  const tightHeader = embedded && headerWidth > 0 && headerWidth < 740;
  const ultraTightHeader = embedded && headerWidth > 0 && headerWidth < 600;
  const canShowSpeakerNotes = !archived && Boolean(path && /\.html?$/i.test(path));
  return <section className={styles.editor} data-embedded={embedded} data-theme={theme}>
    <header
      ref={headerRef}
      className={styles.header}
      data-compact={compactHeader ? 'true' : undefined}
      data-tight={tightHeader ? 'true' : undefined}
    >
      <div className={styles.identity}>
        {!companion && (
          <CloudTooltip label={back}>
            <Button size="xs" variant="ghost" icon={<RiArrowLeftLine />} aria-label={back}
              onClick={() => navigate({ kind: 'home', view: 'projects' })} />
          </CloudTooltip>
        )}
        <CloudTooltip label={filesLabel}>
          <Button size="xs" variant="ghost" icon={filesOpen ? <RiSidebarFoldLine /> : <RiSidebarUnfoldLine />}
            aria-expanded={filesOpen} aria-controls={fileId} aria-label={filesLabel}
            onClick={() => {
              if (embedded && panel) toggle(panel);
              setFilesOpen(open => !open);
            }} />
        </CloudTooltip>
        {embedded ? (
          <CloudTooltip label={t('designFiles.refresh')}>
            <Button size="xs" variant="ghost" icon={<RefreshCw />} aria-label={t('designFiles.refresh')}
              disabled={revoked || pending} onClick={onReload} />
          </CloudTooltip>
        ) : <strong dir="auto" title={project.title}>{project.title}</strong>}
        {dirty && (
          <CloudTooltip label={t('sketch.tooltipDirty')}>
            <span className={styles.dirty} aria-label={t('sketch.tooltipDirty')} />
          </CloudTooltip>
        )}
      </div>
      <Tabs className={styles.modes} size="small" variant="capsule" value={source ? 'source' : 'preview'}
        onValueChange={value => { closeDrawer(); onSourceChange(value === 'source'); }}>
        <TabsList aria-label={project.title}>
          <TabsTrigger value="preview" icon={<RiEyeLine />} aria-label={t('common.preview')}>
            {ultraTightHeader ? null : t('common.preview')}
          </TabsTrigger>
          <TabsTrigger value="source" icon={<RiCodeLine />} aria-label={t('fileViewer.source')}>
            {ultraTightHeader ? null : t('fileViewer.source')}
          </TabsTrigger>
        </TabsList>
      </Tabs>
      <div className={styles.tools} onClick={closeDrawer}>
        {!archived && path && /\.html?$/i.test(path) && <>
          <CloudTooltip label={edit}>
            <Button size="xs" variant="ghost" icon={<RiPencilLine />} aria-label={edit}
              aria-pressed={panel === 'inspect' && !source}
              onClick={() => {
                onSourceChange(false);
                if (!source || panel !== 'inspect') toggle('inspect');
              }} />
          </CloudTooltip>
          {onAnnotate && (
            <CloudTooltip label={mark}>
              <Button size="xs" variant="ghost" icon={<RiChatNewLine />} aria-label={mark}
                data-testid="cloud-annotate-toggle" aria-pressed={annotate} onClick={onAnnotate} />
            </CloudTooltip>
          )}
          <Divider orientation="vertical" />
        </>}
        {!revoked && <CloudProjectActions {...cloud} header compactVisibility={compactHeader} comments={comments}
          commentsOpen={panel === 'comments'} onOpenComments={() => toggle('comments')} />}
        {canShowSpeakerNotes && !tightHeader && (
          <CloudTooltip label={t('fileViewer.speakerNotes')}>
            <Button size="xs" variant="ghost" icon={<NotebookPen size={15} />}
              aria-label={t('fileViewer.speakerNotes')}
              data-testid="cloud-speaker-notes-toggle"
              disabled={revoked} aria-pressed={panel === 'notes'} onClick={() => toggle('notes')} />
          </CloudTooltip>
        )}
        <CloudTooltip label={t('fileViewer.versions.title')}>
          <Button
            size="xs"
            variant="ghost"
            icon={<RiHistoryLine />}
            aria-label={t('fileViewer.versions.title')}
            disabled={revoked}
            aria-pressed={panel === 'versions'}
            className={styles.versionTrigger}
            onClick={() => toggle('versions')}
          >
            <span>{versionBadge ?? 'V1'}</span>
            <ChevronDown size={12} aria-hidden="true" />
          </Button>
        </CloudTooltip>
        {!tightHeader && (
          <CloudTooltip label={t('pluginsHome.facet.export')}>
            <Button size="xs" variant="ghost" icon={<RiDownloadLine />} aria-label={t('pluginsHome.facet.export')}
              disabled={revoked} aria-pressed={panel === 'export'} onClick={() => toggle('export')} />
          </CloudTooltip>
        )}
        {!revoked && project.visibility === 'team' && client.workspaceMemberId && (
          <PresenceBar selfMemberId={client.workspaceMemberId}
            members={(state.activeViewers ?? []).map(({ displayName, ...member }) => ({ ...member, name: displayName }))} />
        )}
        {!archived && !revoked && <CloudForkAction key={project.projectId} client={client}
          projectId={project.projectId} sourceVersionId={project.currentVersionId} canFork={access.canFork}
          canWrite={!access.viewerOnly} onForkSuccess={onForkSuccess} />}
        {!archived && <Button size="sm" variant={access.viewerOnly && access.canFork ? 'secondary' : 'primary'}
          icon={<RiShareLine />} disabled={revoked} aria-pressed={panel === 'share'}
          onClick={() => toggle('share')}>{share}</Button>}
        {embedded && <Dropdown>
          <CloudTooltip label={t('designs.menuMore')}>
            <DropdownTrigger aria-label={t('designs.menuMore')}><Ellipsis size={16} /></DropdownTrigger>
          </CloudTooltip>
          <DropdownContent>
            {tightHeader && canShowSpeakerNotes && (
              <DropdownItem icon={<NotebookPen size={15} />} disabled={revoked} onClick={() => toggle('notes')}>
                {t('fileViewer.speakerNotes')}
              </DropdownItem>
            )}
            {tightHeader && (
              <DropdownItem icon={<RiDownloadLine />} disabled={revoked} onClick={() => toggle('export')}>
                {t('pluginsHome.facet.export')}
              </DropdownItem>
            )}
            <DropdownItem icon={<Maximize />} onClick={onToggleFullscreen}>{t('common.fullscreen')}</DropdownItem>
          </DropdownContent>
        </Dropdown>}
        {!embedded && onToggleFullscreen && (
          <CloudTooltip label={t('common.exitFullscreen')}>
            <Button size="xs" variant="ghost" icon={<Minimize />}
              aria-label={t('common.exitFullscreen')} onClick={onToggleFullscreen} />
          </CloudTooltip>
        )}
      </div>
    </header>
    {notices}
    <div className={styles.body}>
      <aside id={fileId} hidden={!filesOpen} className={styles.files} aria-label={filesLabel}>
        <strong>{filesLabel}</strong>
        <nav aria-label={filesLabel}>
          {manifest.map((file: { path: string; sizeBytes: number; contentType?: string }) => {
            const Icon = file.contentType?.startsWith('image/') ? RiImageLine
              : /\.(html?|css|js|json)$/i.test(file.path) ? RiFileCodeLine : RiFileTextLine;
            return <Button key={file.path} size="sm" variant="ghost" icon={<Icon />}
              aria-current={file.path === path ? 'page' : undefined} disabled={revoked || pending}
              title={file.path} onClick={() => { if (onSelectFile(file.path) !== false) closeDrawer(); }}>
              <bdi>{file.path}{archived && ` · ${file.sizeBytes} B · ${file.contentType || 'application/octet-stream'}`}</bdi>
            </Button>;
          })}
        </nav>
        {!companion && path && !historical && !revoked && !access.viewerOnly && <CloudPilotSlot />}
      </aside>
      {filesOpen && <div className={styles.scrim} onClick={closeDrawer} />}
      {children}
    </div>
  </section>;
}
