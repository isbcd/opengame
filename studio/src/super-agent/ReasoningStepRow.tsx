import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import type { SuperAgentMessage } from '../../../shared/super-agent';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { SimpleMarkdown } from './SimpleMarkdown';
import { formatElapsedDuration, useLiveElapsedMs } from './executionTime';

export function ReasoningStepRow({
  message,
  isStreaming: isStreamingProp,
  isPilot,
  expandedInHistory = false,
  onCopyText,
  onOpenWebUrl,
  onOpenFilePath,
}: {
  message: SuperAgentMessage;
  isStreaming?: boolean;
  isPilot: boolean;
  expandedInHistory?: boolean;
  onCopyText?: (text: string) => void;
  onOpenWebUrl?: (url: string) => void;
  onOpenFilePath?: (filePath: string, label?: string) => void;
}) {
  const { t } = useI18n();
  const isStreaming = isStreamingProp ?? message.status === 'streaming';
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const liveElapsedMs = useLiveElapsedMs(message.createdAt, isStreaming && !isPilot);
  const hasBody = Boolean(message.text?.trim());
  const inline = isPilot && (isStreaming || expandedInHistory);
  const expanded = hasBody && (inline || (userExpanded ?? isStreaming));
  const bodyRef = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    if (isPilot && !isStreaming) setUserExpanded(null);
  }, [isPilot, isStreaming]);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body || !isStreaming || !isPilot) {
      follow.current = true;
      return;
    }
    if (follow.current) body.scrollTop = body.scrollHeight;
  }, [expanded, isStreaming, isPilot, message.text]);
  const durationLabel = !isStreaming && message.durationMs !== undefined
    ? t('Thought for {duration}', { duration: formatElapsedDuration(message.durationMs) })
    : isStreaming
      ? (liveElapsedMs >= 1000
          ? `${t('Thinking…')} · ${formatElapsedDuration(liveElapsedMs)}`
          : t('Thinking…'))
      : t('Reasoning');

  const headerContent = (
    <>
      <span className="om-sa-reasoning-icon" data-streaming={isStreaming || undefined}>
        <RemixIcon name={isStreaming ? 'loader-4-line' : 'sparkling-line'} size={14} />
      </span>
      <span className={isStreaming ? 'om-sa-reasoning-label om-sa-shimmer-text' : 'om-sa-reasoning-label'}>
        {durationLabel}
      </span>
      {!isPilot && !isStreaming && message.text && (
        <span className="om-sa-tool-summary">{message.text.slice(0, 120)}</span>
      )}
      {hasBody && (
        <span className="om-sa-step-trail">
          <span className="om-sa-step-chevron" aria-hidden="true">
            <RemixIcon name="arrow-down-s-line" size={14} />
          </span>
        </span>
      )}
    </>
  );

  return (
    <div className="om-sa-reasoning-row" data-open={expanded || undefined}>
      {!inline && (hasBody ? (
        <Button
          variant="plain"
          type="button"
          className="om-sa-reasoning-trigger"
          aria-expanded={expanded}
          onClick={() => setUserExpanded(prev => !(prev ?? isStreaming))}
        >
          {headerContent}
        </Button>
      ) : (
        <div className="om-sa-reasoning-trigger" data-static="true">
          {headerContent}
        </div>
      ))}
      {expanded && message.text && (
        <div
          ref={bodyRef}
          className="om-sa-reasoning-body"
          tabIndex={isPilot && isStreaming ? 0 : undefined}
          data-live={(isPilot && isStreaming) || undefined}
          onScroll={event => {
            const body = event.currentTarget;
            follow.current = body.scrollHeight - body.clientHeight - body.scrollTop <= 12;
          }}
        >
          {isPilot ? (
            <div className="om-sa-reasoning-para">{message.text.trim()}</div>
          ) : (
            <SimpleMarkdown
              content={message.text.trim()}
              compact
              onCopyCode={onCopyText}
              onOpenWebUrl={onOpenWebUrl}
              onOpenFilePath={onOpenFilePath}
            />
          )}
        </div>
      )}
    </div>
  );
}
