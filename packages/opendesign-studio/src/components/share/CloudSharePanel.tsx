import { useEffect, useRef, useState } from 'react';
import { Button as CloudButton } from 'open-design-ui-tabs/button';
import { RiLink } from 'open-design-ui-tabs/icons';
import { useI18n, type useT } from '../../i18n';
import type {
  DesignCloudClient,
  DesignProjectCapabilities,
  DesignPublicationRecord,
} from '../../providers/design-cloud-client';
import { cloudShareCopy } from './cloud-share-copy';
import styles from './ShareTab.module.css';

export interface CloudShareProps {
  client: DesignCloudClient;
  projectId: string;
  capabilities: DesignProjectCapabilities;
  currentRevision?: string;
  currentVersionId?: string | null;
  workspaceReadOnly?: boolean;
}

type Command =
  | 'publishProject'
  | 'updatePublication'
  | 'rotatePublication'
  | 'stopPublication'
  | 'resumePublication';

function PublishedLinkControls({
  url,
  copying,
  feedback,
  disabled = false,
  onCopy,
  t,
}: {
  url: string;
  copying: boolean;
  feedback: 'copied' | 'failed' | null;
  disabled?: boolean;
  onCopy: () => void;
  t: ReturnType<typeof useT>;
}) {
  const copied = !copying && feedback === 'copied';
  return (
    <div className={`chrome-publish-plain ${styles.publishedLink}`}>
      <div className={`chrome-publish-url ${styles.publishedUrl}`} title={url}>
        <RiLink size={12} className={styles.publishedLinkIcon} />
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: 'inherit', textDecoration: 'none', overflow: 'hidden', textOverflow: 'ellipsis' }}
        >
          {url}
        </a>
      </div>
      <div className={`chrome-publish-actions ${styles.publishedActions}`}>
        <CloudButton
          size="sm"
          variant="primary"
          disabled={disabled || copying}
          aria-busy={copying || undefined}
          onClick={onCopy}
        >
          {copying
            ? t('fileViewer.copyingLink')
            : copied
              ? t('preview.shareCopied')
              : t('fileViewer.copyShareLink')}
        </CloudButton>
      </div>
      {feedback === 'failed' ? (
        <p className={styles.copyHint} role="status">
          {t('fileViewer.copyLinkManually')}
        </p>
      ) : null}
    </div>
  );
}

export function ShareTab({
  cloudShare,
  t,
  copyShareLink,
}: {
  cloudShare: CloudShareProps;
  t: ReturnType<typeof useT>;
  copyShareLink: (url: string) => Promise<boolean>;
}) {
  const { client, projectId, capabilities, currentRevision, currentVersionId, workspaceReadOnly = false } = cloudShare;
  const { locale } = useI18n();
  const labels = cloudShareCopy(locale);
  const { canPublish, canStopShare } = capabilities;
  const [publication, setPublication] = useState<DesignPublicationRecord | null>();
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState<Error | null>(null);
  const [pending, setPending] = useState<Command | null>(null);
  const [copying, setCopying] = useState(false);
  const [feedback, setFeedback] = useState<'copied' | 'failed' | null>(null);
  const sequence = useRef(0);

  useEffect(() => {
    const id = ++sequence.current;
    setPublication(undefined);
    setError(null);
    setPending(null);
    setFeedback(null);
    setCopying(false);
    void client.getPublication(projectId).then(
      result => {
        if (sequence.current === id) setPublication(result);
      },
      reason => {
        if (sequence.current === id) setError(reason instanceof Error ? reason : new Error());
      },
    );
    return () => {
      sequence.current++;
    };
  }, [client, projectId, retry]);

  useEffect(() => {
    if (feedback !== 'copied') return;
    const timer = window.setTimeout(() => setFeedback(null), 1800);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  async function copy(url: string) {
    const id = sequence.current;
    setCopying(true);
    const ok = await copyShareLink(url).catch(() => false);
    if (sequence.current === id) {
      setCopying(false);
      setFeedback(ok ? 'copied' : 'failed');
    }
  }

  async function run(command: Command) {
    if (pending) return;
    const id = ++sequence.current;
    setPending(command);
    setCopying(false);
    setFeedback(null);
    setError(null);
    try {
      const requestId = crypto.randomUUID();
      const input =
        command === 'publishProject' || command === 'updatePublication'
          ? { requestId, versionId: currentVersionId ?? undefined }
          : { requestId };
      const result = await client[command](projectId, input);
      if (sequence.current === id) setPublication(result);
    } catch (reason) {
      if (sequence.current === id) setError(reason instanceof Error ? reason : new Error());
    } finally {
      if (sequence.current === id) setPending(null);
    }
  }

  function action(command: Command, label: string, primary = false) {
    return (
      <CloudButton
        size="sm"
        variant={primary ? 'primary' : 'secondary'}
        disabled={!!pending}
        aria-busy={pending === command}
        onClick={() => void run(command)}
      >
        {label}
      </CloudButton>
    );
  }

  const outdated = Boolean(currentRevision && currentRevision !== publication?.sourceRevision);
  return (
    <div className={`chrome-unified-panel ${styles.panel} ${styles.cloud}`}>
      {error && <div role="alert">{error.message || t('fileViewer.publishFileConnectionFailed')}</div>}
      {publication === undefined ? (
        error ? (
          <CloudButton size="sm" variant="secondary" onClick={() => setRetry(value => value + 1)}>
            {t('fileViewer.shareUpdateRetry')}
          </CloudButton>
        ) : (
          <span role="status">{t('common.loading')}</span>
        )
      ) : publication === null ? (
        canPublish ? (
          <>
            <span>{t('fileViewer.publishSingleFileDescription')}</span>
            {action('publishProject', labels.publish, true)}
          </>
        ) : (
          <span>{workspaceReadOnly ? labels.workspaceReadOnly : labels.restricted}</span>
        )
      ) : publication.status === 'stopped' ? (
        <>
          <span role="status">{labels.paused}</span>
          {canPublish && action('resumePublication', labels.resume, true)}
          {canPublish && action('rotatePublication', labels.replace)}
        </>
      ) : (
        <>
          <PublishedLinkControls
            url={publication.url}
            copying={copying}
            feedback={feedback}
            disabled={!!pending}
            onCopy={() => void copy(publication.url)}
            t={t}
          />
          <div className={styles.linkAccessDescription} title={`${labels.generation} ${publication.generation}`}>
            {labels.revision} <bdi>{publication.sourceRevision}</bdi>
          </div>
          <div className={styles.linkAccessDescription}>
            {locale.startsWith('zh')
              ? '访客打开链接可直接交互，并支持登录打点评论（自动同步回你的项目）。'
              : 'Visitors can interact with the shared link and sign in to leave pinned comments that sync back to your project.'}
          </div>
          {canPublish && outdated && <strong>{t('fileViewer.shareUpdateHint')}</strong>}
          {canPublish && action('updatePublication', labels.update, outdated)}
          {canPublish && action('rotatePublication', labels.reset)}
          {(canStopShare || canPublish) && action('stopPublication', labels.stop)}
        </>
      )}
    </div>
  );
}
