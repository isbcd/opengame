import { RiUserLine } from 'open-design-ui-tabs/icons';
import { useCloudMemberConsole } from './useCloudMemberConsole';
import { ChevronDown, Plus, Users, UserPlus } from '../../shims/lucide-icons';
import {
  Button, Dropdown, DropdownContent, DropdownItem, DropdownRadioGroup, DropdownRadioItem,
  DropdownSeparator, DropdownSub, DropdownSubTrigger, DropdownTrigger,
} from 'open-design-ui-tabs';
import styles from './CloudProjectsHome.module.css';
import type { WorkspaceCollabContext, WorkspaceDirectoryItem } from '../../shims/contracts';
import { useEffect, useRef, useState } from 'react';
import { workspaceLabel } from './workspace-label';
import { useI18n } from '../../i18n';
import { teamConsoleUrl } from '../EntryNavRail';
import { cloudDirectory, type useCloudWorkspaceSession } from './useCloudWorkspaceSession';

function WorkspaceAvatar({ workspace }: { workspace: WorkspaceDirectoryItem }) {
  const initial = Array.from(workspaceLabel(workspace.workspaceName).trim())[0]?.toUpperCase();
  const tone = Array.from(workspace.workspaceId).reduce((sum, char) => sum + char.charCodeAt(0), 0) % 4;
  return <span className={styles.avatar} data-tone={tone} aria-hidden="true">
    {workspace.workspaceType === 'personal' ? <RiUserLine size={16} /> : initial}
  </span>;
}

export function CloudWorkspaceSwitcher({ context, select, disabled }: {
  context: WorkspaceCollabContext;
  select: ReturnType<typeof useCloudWorkspaceSession>['select'];
  disabled: boolean;
}) {
  const { t } = useI18n();
  const memberConsole = useCloudMemberConsole(context);
  const [items, setItems] = useState<WorkspaceDirectoryItem[]>([]);
  const [attempt, retry] = useState(0);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const switching = useRef<AbortController | undefined>(undefined);
  const currentItem = useRef<HTMLDivElement>(null);
  useEffect(() => () => switching.current?.abort(), []);
  useEffect(() => {
    const abort = new AbortController();
    setFailed(false);
    void cloudDirectory(abort.signal).then(rows => {
      if (abort.signal.aborted) return;
      if (!rows.some(row => row.workspaceId === context.workspaceId && row.workspaceMemberId === context.workspaceMemberId)) {
        setItems([]);
        setFailed(true);
        return;
      }
      setItems(rows);
    }, () => { if (!abort.signal.aborted) setFailed(true); });
    return () => abort.abort();
  }, [context, attempt]);

  const base = context.workspaceSettingsUrl;
  const current = items.find(row => row.workspaceId === context.workspaceId);
  const name = workspaceLabel(current?.workspaceName || context.workspaceName || '') || t('workspaceSwitcher.title');

  function switchTo(value: string) {
    const target = items.find(row => row.workspaceId === value);
    if (!target || target === current || pending || disabled) return;
    setPending(true);
    const abort = new AbortController();
    switching.current = abort;
    void select(target, abort.signal).catch(() => {
      if (!abort.signal.aborted) setFailed(true);
    }).finally(() => { if (!abort.signal.aborted) setPending(false); });
  }

  return <>
    <Dropdown>
      <DropdownTrigger className={styles.switcher} aria-label={t('workspaceSwitcher.title') + ' · ' + name}
        disabled={pending || disabled || !current}>
        <WorkspaceAvatar workspace={current ?? context} /><bdi>{name}</bdi><ChevronDown size={14} />
      </DropdownTrigger>
      <DropdownContent className={styles.workspaceMenu}>
        <div className={styles.caption}>{t('workspaceSwitcher.current')}</div>
        <DropdownSub onOpenChangeComplete={open => {
          if (!open || !currentItem.current) return;
          currentItem.current.focus({ preventScroll: true });
          currentItem.current.scrollIntoView({ block: 'nearest' });
        }}>
          <DropdownSubTrigger className={styles.current}>
            <WorkspaceAvatar workspace={current ?? context} />
            <span className={styles.currentDetails}><bdi>{name}</bdi><small>{t(`workspaceSwitcher.${context.role}` as const)}</small></span>
          </DropdownSubTrigger>
          <DropdownContent className={styles.directory} alignOffset={-43} sideOffset={12}>
            <div className={styles.heading}>{t('workspaceSwitcher.switch')}</div>
            <DropdownRadioGroup value={context.workspaceId} onValueChange={switchTo}>
              {items.map(row => <DropdownRadioItem key={row.workspaceId} value={row.workspaceId}
                ref={row.workspaceId === context.workspaceId ? currentItem : undefined}>
                <span className={styles.workspaceRow}>
                  <WorkspaceAvatar workspace={row} /><bdi>{workspaceLabel(row.workspaceName)}</bdi>
                </span>
              </DropdownRadioItem>)}
            </DropdownRadioGroup>
          </DropdownContent>
        </DropdownSub>
        {base && /^https?:\/\//.test(base) && <>
          {items.length >= 50 ? <DropdownItem disabled>{t('workspaceSwitcher.limitReached')}</DropdownItem>
            : <DropdownItem className={styles.create} icon={<Plus />} render={<a href={teamConsoleUrl(base, 'create-team') ?? undefined} target="_blank" rel="noopener noreferrer" />}>
              {t('workspaceSwitcher.createTeam')}
            </DropdownItem>}
        </>}
        {(memberConsole.members || memberConsole.invite) && <DropdownSeparator />}
        {memberConsole.members && <DropdownItem icon={<Users />} disabled={memberConsole.pending}
          onClick={() => void memberConsole.open('members')}>{t('workspaceSwitcher.manage')}</DropdownItem>}
        {memberConsole.invite && <DropdownItem icon={<UserPlus />} disabled={memberConsole.pending}
          onClick={() => void memberConsole.open('invite')}>{t('workspaceSwitcher.inviteMembers')}</DropdownItem>}
      </DropdownContent>
    </Dropdown>
    {memberConsole.failed && <span role="alert">{t('account.openFailed')}</span>}
    {failed && <span role="alert">{t('designs.statusRefreshFailed')} <Button variant="secondary" size="sm"
      onClick={() => retry(value => value + 1)}>{t('preview.retry')}</Button></span>}
  </>;
}
