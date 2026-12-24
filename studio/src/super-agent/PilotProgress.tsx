import { useState, type ReactNode } from 'react';
import { Button } from 'open-design-ui/button';
import type { SuperAgentMessage, SuperAgentTurnActivity } from '../../../shared/super-agent';
import { useI18n, type Translate } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { formatElapsedDuration } from './executionTime';

export function PilotSummary({ running, waiting, failed, stopped, finished, duration }: {
  running: boolean;
  waiting: boolean;
  failed: boolean;
  stopped: boolean;
  finished: boolean;
  duration?: number;
}) {
  const { t, formatNumber } = useI18n();
  const active = running && !waiting;
  const title = waiting ? t('Waiting for approval…')
    : active ? t('Executing')
      : failed ? t('Failed')
        : stopped ? t('Stopped')
          : finished ? t('Completed') : t('Process details');
  const icon = active ? 'loader-4-line' : failed ? 'error-warning-line'
    : stopped || waiting ? 'pause-fill' : finished ? 'checkbox-circle-line' : 'time-line';
  const seconds = (active ? Math.floor : Math.round)(Math.max(0, duration ?? 0) / 1000);
  const unit = (value: number, unit: string) => formatNumber(value, { style: 'unit', unit, unitDisplay: 'short' });
  const time = seconds < 60 ? unit(seconds, 'second')
    : [unit(Math.floor(seconds / 60), 'minute'), unit(seconds % 60, 'second')].join(' ');
  return (
    <>
      <span className={active ? 'om-sa-work-summary-spinner' : 'om-sa-pilot-result'} aria-hidden="true">
        <RemixIcon name={icon} size={16} />
      </span>
      <span className="om-sa-work-summary-label">{title}</span>
      {duration !== undefined && (
        <span className="om-sa-work-summary-timer">· {active ? time : t('Worked for {duration}', {
          duration: duration < 1000 ? formatElapsedDuration(duration) : time,
        })}</span>
      )}
    </>
  );
}

function groupKind(entry: SuperAgentMessage) {
  if (entry.role === 'reasoning') return 'thought';
  if (entry.role === 'assistant') return 'note';
  const event = entry.toolEvent;
  if (event?.category === 'file_read') return 'read';
  if (event?.category === 'file_write' || event?.category === 'file_edit') return 'write';
  return 'tools';
}

type Group = { id: string; kind: ReturnType<typeof groupKind>; items: SuperAgentMessage[]; rows: ReactNode[] };

function groupLabel(t: Translate, { kind, items }: Group) {
  if (kind === 'note') return t('Plan');
  if (kind === 'thought') {
    const ms = items[0].durationMs;
    return ms === undefined ? t('Reasoning') : t('Thought for {duration}', { duration: formatElapsedDuration(ms) });
  }
  if (kind === 'read' || kind === 'write') {
    const paths = items.map(({ toolEvent: event }) => event?.files?.length
      ? event.files.map(file => file.path) : [event?.fileOp?.path]);
    if (paths.every(files => files.every(Boolean))) {
      const count = new Set(paths.flat()).size;
      return kind === 'read' ? t('Files read: {count}', { count }) : t('Files updated: {count}', { count });
    }
  }
  return t('Execution steps ({count})', { count: items.length });
}

export function PilotLiveProgress({ entries, rows, selfHealedIds, activeReasoningId, status, activity }: {
  entries: SuperAgentMessage[];
  selfHealedIds: ReadonlySet<string>;
  rows: ReactNode[];
  activeReasoningId?: string;
  status: string;
  activity?: SuperAgentTurnActivity;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState<string | null>(null);
  const last = entries.at(-1);
  const runningTool = entries.some(item => item.toolEvent?.status === 'running');
  const currentThought = !runningTool && last?.role === 'reasoning' && last.id === activeReasoningId
    && last.status === 'streaming' && Boolean(last.text.trim());
  const currentNote = !runningTool && last?.role === 'assistant' && activity?.phase !== 'tool'
    && activity?.phase !== 'connecting' && activity?.phase !== 'waiting_approval';
  const current = currentThought || currentNote;
  const plan = !runningTool && activity?.phase === 'thinking'
    ? activity.plan?.find(item => item.status === 'in_progress')?.content.trim() : undefined;
  const groups: Group[] = [];
  const important: ReactNode[] = [];
  entries.forEach((entry, index) => {
    if (current && entry === last) return;
    const ev = entry.toolEvent;
    if (ev?.status === 'running') return;
    if (ev && ((ev.status !== 'completed' && !selfHealedIds.has(entry.id))
      || ev.artifactId || ev.actionCard || ev.tuningCard || ev.validationPassed === false)) {
      important.push(rows[index]);
      return;
    }
    const kind = groupKind(entry);
    const prev = groups.at(-1);
    if (prev?.kind === kind && kind !== 'thought' && kind !== 'note') {
      prev.items.push(entry);
      prev.rows.push(rows[index]);
    } else {
      groups.push({ id: entry.id, kind, items: [entry], rows: [rows[index]] });
    }
  });
  // Bound the live summary without removing any steps from the chronological record.
  const visible = groups.length <= 3 ? groups : [
    {
      id: 'earlier',
      kind: 'tools' as const,
      items: groups.slice(0, -2).flatMap(group => group.items),
      rows: groups.slice(0, -2).flatMap(group => group.rows),
    },
    ...groups.slice(-2),
  ];
  const selected = visible.find(group => group.id === open);
  return (
    <>
      <div className="om-sa-pilot-current">
        {!currentNote && (plan || !currentThought) && (
          <div className="om-sa-live-reply-phase" role="status">{plan || status}</div>
        )}
        {current && rows.at(-1)}
      </div>
      {important}
      {groups.length > 0 && (
        <div className="om-sa-pilot-history">
          {visible.map(group => (
            <Button key={group.id} type="button" variant="plain" aria-expanded={selected === group}
              onClick={() => setOpen(selected === group ? null : group.id)}>
              <RemixIcon name={group.kind === 'thought' ? 'sparkling-line' : group.kind === 'read' ? 'folder-open-line'
                : group.kind === 'write' ? 'file-code-line' : 'clipboard-line'} size={14} />
              {groupLabel(t, group)}
              <RemixIcon name="arrow-down-s-line" size={13} />
            </Button>
          ))}
        </div>
      )}
      {selected?.rows}
    </>
  );
}
