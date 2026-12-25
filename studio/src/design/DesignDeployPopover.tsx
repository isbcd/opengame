import { WebPublishPopover } from '../components/WebPublishPopover';
import './designHeaderActions.css';

export interface DesignDeployPopoverProps {
  projectId: string;
  filePath?: string;
  fileCount?: number;
  title?: string;
  revisionKey?: string;
  onNotify: (message: string, variant?: 'info' | 'error') => void;
  onCopyUrl: (url: string) => void | Promise<void>;
  onOpenAccount?: () => void;
  triggerClassName?: string;
}

/**
 * Header popover for publishing a Design Studio project to Open Design Cloud
 * via the shared WebPublishPopover abstraction.
 */
export function DesignDeployPopover({
  projectId,
  filePath,
  fileCount,
  title,
  revisionKey,
  onNotify,
  onCopyUrl,
  onOpenAccount,
  triggerClassName,
}: DesignDeployPopoverProps) {
  return (
    <WebPublishPopover
      targetKind="design"
      targetId={projectId}
      filePath={filePath}
      fallbackFileCount={fileCount}
      title={title}
      revisionKey={revisionKey}
      triggerClassName={triggerClassName}
      onNotify={onNotify}
      onCopyUrl={onCopyUrl}
      onOpenAccount={onOpenAccount}
    />
  );
}
