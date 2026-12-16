import { Dialog } from '@base-ui/react/dialog';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { RemixIcon } from '../../../../packages/design-system/react/RemixIcons';
import type { MigratedCloudItem } from './migrationAdapter';
import './migration.css';

export interface ArchivedProjectPreviewModalProps {
  item: MigratedCloudItem | null;
  onClose: () => void;
  onDownloadRaw: (item: MigratedCloudItem) => void;
}

export function ArchivedProjectPreviewModal({
  item,
  onClose,
  onDownloadRaw,
}: ArchivedProjectPreviewModalProps) {
  return (
    <Dialog.Root open={Boolean(item)} onOpenChange={open => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="om-mig-backdrop" />
        <Dialog.Popup className="om-mig-popup">
          <div className="om-mig-header">
            <div className="om-mig-header-main">
              <Dialog.Title className="om-mig-title">
                {item?.title ?? '云端备份预览'}
              </Dialog.Title>
              <span className="om-mig-muted">
                {item?.formatLabel} · 已保存在「{item?.workspaceName}」
              </span>
            </div>
            <IconButton
              aria-label="关闭"
              icon={<RemixIcon name="close-line" size={16} />}
              onClick={onClose}
            />
          </div>

          <div className="om-mig-body">
            <div className="om-mig-card-notice">
              <strong className="om-mig-section-title">已安全备份到云端，暂不支持在线编辑</strong>
              <p className="om-mig-muted" style={{ margin: 0 }}>
                你可以随时在这里查看作品预览，或把原始文件下载回本地继续用。后续云端支持该类型编辑后，无需重新导入就能直接打开改。
              </p>
            </div>

            <div className="om-mig-archive-stage">
              <RemixIcon name="image-line" size={28} />
              <strong>静态预览图</strong>
              <span className="om-mig-muted">
                文件来源：{item?.sourceLabel} · 导入时间：{item?.migratedAt}
              </span>
            </div>
          </div>

          <div className="om-mig-footer">
            <span className="om-mig-muted">原始文件完整保存在云端，随时可下载</span>
            <div className="om-mig-footer-actions">
              <Button type="button" size="sm" variant="secondary" onClick={onClose}>
                关闭
              </Button>
              {item && (
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  icon={<RemixIcon name="download-2-line" size={14} />}
                  onClick={() => onDownloadRaw(item)}
                >
                  下载原始文件
                </Button>
              )}
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
