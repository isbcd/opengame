import { useEffect, useMemo, useState } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { RemixIcon } from '../../../../packages/design-system/react/RemixIcons';
import {
  defaultMockMigrationAdapter,
  type AccountMatchResult,
  type CloudMigrationAdapter,
  type LocalScanResult,
  type MigratedCloudItem,
} from './migrationAdapter';
import './migration.css';

export interface DesktopMigrationModalProps {
  open: boolean;
  onClose: () => void;
  onCompleted: (items: MigratedCloudItem[]) => void;
  onNotify: (message: string, variant?: 'info' | 'error') => void;
  adapter?: CloudMigrationAdapter;
}

type Step = 1 | 2 | 3 | 4;

export function DesktopMigrationModal({
  open,
  onClose,
  onCompleted,
  onNotify,
  adapter = defaultMockMigrationAdapter,
}: DesktopMigrationModalProps) {
  const [step, setStep] = useState<Step>(1);
  const [accountInfo, setAccountInfo] = useState<AccountMatchResult | null>(null);
  const [targetAccount, setTargetAccount] = useState('');
  const [scan, setScan] = useState<LocalScanResult | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [workspaceId, setWorkspaceId] = useState('ws-personal');
  const [uploading, setUploading] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [uploadMsg, setUploadMsg] = useState('');
  const [failedIds, setFailedIds] = useState<string[]>([]);
  const [softHidden, setSoftHidden] = useState(true);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    setStep(1);
    setUploading(false);
    setUploadPct(0);
    setUploadMsg('');
    setFailedIds([]);
    setSoftHidden(true);
    setConfirmDeleteOpen(false);
    let cancelled = false;
    void (async () => {
      const [acct, scanned] = await Promise.all([
        adapter.checkAccountMatch(),
        adapter.scanLocalProjects(),
      ]);
      if (cancelled) return;
      setAccountInfo(acct);
      setTargetAccount(acct.cloudEmail);
      setScan(scanned);
      setSelectedIds(new Set(scanned.items.filter(i => i.defaultSelected).map(i => i.id)));
      const personal = scanned.workspaces.find(w => w.kind === 'personal') ?? scanned.workspaces[0];
      if (personal) setWorkspaceId(personal.id);
    })();
    return () => {
      cancelled = true;
    };
  }, [open, adapter]);

  const selectedItems = useMemo(
    () => (scan ? scan.items.filter(i => selectedIds.has(i.id)) : []),
    [scan, selectedIds],
  );
  const totalMb = useMemo(
    () => selectedItems.reduce((sum, item) => sum + item.sizeMb, 0),
    [selectedItems],
  );
  const selectedWorkspace = useMemo(
    () => scan?.workspaces.find(w => w.id === workspaceId) ?? null,
    [scan, workspaceId],
  );

  const toggleItem = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const runUpload = async (idsToUpload?: string[]) => {
    if (!scan || !selectedWorkspace) return;
    const ids = idsToUpload ?? selectedItems.map(i => i.id);
    if (ids.length === 0) return;
    setUploading(true);
    setFailedIds([]);
    try {
      const res = await adapter.startMigrationUpload({
        targetAccount,
        workspaceId: selectedWorkspace.id,
        selectedIds: ids,
        onProgress: (pct, msg) => {
          setUploadPct(pct);
          setUploadMsg(msg);
        },
      });
      if (!res.ok) {
        setFailedIds(res.failedIds);
        onNotify('网络中断，已保存当前进度，可只重试未完成的项目', 'error');
        return;
      }
      const migrated: MigratedCloudItem[] = selectedItems.map(item => ({
        id: `cloud-${item.id}`,
        title: item.title,
        formatLabel: item.formatLabel,
        editable: item.bucket === 'editable',
        workspaceName: selectedWorkspace.name,
        sourceLabel: '旧版桌面端',
        migratedAt: '刚刚导入',
        sharedByTeam: selectedWorkspace.kind === 'team',
      }));
      onCompleted(migrated);
      setStep(4);
    } finally {
      setUploading(false);
    }
  };

  const handleToggleSoftHide = async () => {
    const next = !softHidden;
    await adapter.setLocalSoftHide(next);
    setSoftHidden(next);
    onNotify(
      next
        ? '已在旧桌面端暂时隐藏这批项目（电脑本地原文件完好）'
        : '已恢复在旧桌面端列表中显示',
      'info',
    );
  };

  const handleRevokeAuth = async () => {
    await adapter.revokeUploadAuth();
    onNotify('已断开本次旧端上传连接，已导入云端的项目不受影响', 'info');
  };

  const handleConfirmDeleteCopies = async () => {
    await adapter.deleteCloudCopies(selectedItems.map(i => `cloud-${i.id}`));
    setConfirmDeleteOpen(false);
    onCompleted([]);
    onNotify('已删除刚导入的云端副本，你电脑里的本地原文件完好无损', 'info');
    onClose();
  };

  const stepLabels: Array<{ id: Step; label: string }> = [
    { id: 1, label: '1. 确认账号' },
    { id: 2, label: '2. 选择项目' },
    { id: 3, label: '3. 核对并上传' },
    { id: 4, label: '4. 导入完成' },
  ];

  return (
    <Dialog.Root open={open} onOpenChange={nextOpen => { if (!nextOpen) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="om-mig-backdrop" />
        <Dialog.Popup className="om-mig-popup">
          <div className="om-mig-header">
            <div className="om-mig-header-main">
              <Dialog.Title className="om-mig-title">从旧版桌面端导入项目</Dialog.Title>
              <div className="om-mig-steps">
                {stepLabels.map(s => (
                  <span
                    key={s.id}
                    className="om-mig-step-pill"
                    data-active={step === s.id}
                    data-done={step > s.id}
                  >
                    {s.label}
                  </span>
                ))}
              </div>
            </div>
            <IconButton
              aria-label="关闭"
              icon={<RemixIcon name="close-line" size={16} />}
              onClick={onClose}
            />
          </div>

          <div className="om-mig-body">
            {step === 1 && accountInfo && (
              <>
                <div className="om-mig-lead">
                  <h3 className="om-mig-lead-title">检测到旧桌面端与网页版登录了不同账号</h3>
                  <p className="om-mig-muted" style={{ margin: 0 }}>
                    为了避免旧作品散落在两个账号下，请先选择要把项目导入到哪个账号。
                  </p>
                </div>

                <div className="om-mig-acct-grid">
                  <div className="om-mig-acct-box">
                    <span className="om-mig-muted">旧桌面端账号</span>
                    <span className="om-mig-acct-email">{accountInfo.desktopEmail}</span>
                    <span className="om-mig-muted">本地共 {accountInfo.localProjectCount} 个项目</span>
                  </div>
                  <span className="om-mig-muted" style={{ textAlign: 'center', fontWeight: 600 }}>≠</span>
                  <div className="om-mig-acct-box">
                    <span className="om-mig-muted">当前网页账号</span>
                    <span className="om-mig-acct-email">{accountInfo.cloudEmail}</span>
                    <span className="om-mig-muted">当前登录</span>
                  </div>
                </div>

                <div className="om-mig-actions-stack">
                  <Button
                    type="button"
                    variant="primary"
                    onClick={() => {
                      setTargetAccount(`${accountInfo.cloudEmail}（同账号合并）`);
                      setStep(2);
                    }}
                  >
                    切换到同一账号并导入（推荐）
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setTargetAccount(accountInfo.cloudEmail);
                      setStep(2);
                    }}
                  >
                    直接导入到当前网页账号（{accountInfo.cloudEmail}）
                  </Button>
                </div>
              </>
            )}

            {step === 2 && scan && (
              <>
                <p className="om-mig-muted" style={{ margin: 0 }}>
                  勾选需要带上云的项目；未勾选的内容会继续留在你电脑本地，不会上传。
                </p>

                <div className="om-mig-card">
                  <div className="om-mig-section-head">
                    <strong className="om-mig-section-title">导入后即可在线编辑</strong>
                    <span className="om-mig-badge">网页 / 演示稿</span>
                  </div>
                  {scan.items.filter(i => i.bucket === 'editable').map(item => (
                    <div key={item.id} className="om-mig-row">
                      <label className="om-mig-check-label">
                        <input type="checkbox" checked={selectedIds.has(item.id)} onChange={() => toggleItem(item.id)} />
                        <span>{item.title}</span>
                        <span className="om-mig-muted">· {item.formatLabel}</span>
                      </label>
                      <span className="om-mig-muted">{item.sizeMb} MB</span>
                    </div>
                  ))}
                </div>

                <div className="om-mig-card">
                  <div className="om-mig-section-head">
                    <strong className="om-mig-section-title">先备份到云端，随时查看或下载原文件</strong>
                    <span className="om-mig-badge">后续支持在线编辑</span>
                  </div>
                  {scan.items.filter(i => i.bucket === 'archived').map(item => (
                    <div key={item.id} className="om-mig-row">
                      <label className="om-mig-check-label">
                        <input type="checkbox" checked={selectedIds.has(item.id)} onChange={() => toggleItem(item.id)} />
                        <span>{item.title}</span>
                        <span className="om-mig-muted">· {item.formatLabel}</span>
                      </label>
                      <span className="om-mig-muted">{item.sizeMb} MB</span>
                    </div>
                  ))}
                </div>

                <div className="om-mig-card">
                  <div className="om-mig-section-head">
                    <strong className="om-mig-section-title">电脑上的外部文件夹</strong>
                    <span className="om-mig-badge">默认不选 · 勾选后核对文件</span>
                  </div>
                  {scan.items.filter(i => i.bucket === 'external_dir').map(item => {
                    const checked = selectedIds.has(item.id);
                    return (
                      <div key={item.id} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <div className="om-mig-row">
                          <label className="om-mig-check-label">
                            <input type="checkbox" checked={checked} onChange={() => toggleItem(item.id)} />
                            <span>{item.title}</span>
                          </label>
                          <span className="om-mig-muted">{item.sizeMb} MB</span>
                        </div>
                        {checked && item.externalFiles && (
                          <div className="om-mig-ext-files">
                            <strong className="om-mig-section-title">本次将上传这些文件：</strong>
                            <div className="om-mig-muted">
                              {item.externalFiles.map(f => `${f.name} (${f.sizeMb} MB)`).join(' · ')}
                            </div>
                            {item.skippedSensitiveFiles && item.skippedSensitiveFiles.length > 0 && (
                              <div className="om-mig-muted">
                                已自动跳过隐私文件（{item.skippedSensitiveFiles.join('、')}），不会上传。
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                <div className="om-mig-card-notice">
                  <strong className="om-mig-section-title">哪些内容会继续留在你电脑本地？</strong>
                  <p className="om-mig-muted" style={{ margin: 0 }}>
                    • 本地 AI 编程工具（Claude Code / Codex）和自带 API Key 不会带到云端；如需继续使用本地工具，可通过云端 MCP 连接。<br />
                    • 超过 200 MB 的大工程和本机插件会继续保留在旧桌面端。
                  </p>
                </div>

                <div className="om-mig-card">
                  <strong className="om-mig-section-title">导入到哪个空间？</strong>
                  <div className="om-mig-ws-grid">
                    {scan.workspaces.map(ws => (
                      <Button
                        key={ws.id}
                        type="button"
                        variant="ghost"
                        className="om-mig-ws-option"
                        data-selected={workspaceId === ws.id}
                        disabled={ws.kind === 'enterprise_locked'}
                        onClick={() => setWorkspaceId(ws.id)}
                      >
                        <strong style={{ fontSize: 13 }}>{ws.name}</strong>
                        <span className="om-mig-muted">{ws.description}</span>
                      </Button>
                    ))}
                  </div>
                  {selectedWorkspace?.kind === 'team' && (
                    <div className="om-mig-card-notice" role="alert">
                      <span className="om-mig-muted">
                        导入到「{selectedWorkspace.name}」后，团队成员都可以查看、导出，或复制一份继续改。请确认不含个人私稿。
                      </span>
                    </div>
                  )}
                </div>
              </>
            )}

            {step === 3 && scan && (
              <>
                <div className="om-mig-lead">
                  <h3 className="om-mig-lead-title">开始上传前，再核对一次</h3>
                  <p className="om-mig-muted" style={{ margin: 0 }}>
                    点击下方「确认开始导入」之前，不会上传你电脑里的任何文件。
                  </p>
                </div>

                <div className="om-mig-card">
                  <div className="om-mig-row-plain">
                    <span className="om-mig-muted">导入到</span>
                    <strong style={{ fontSize: 13 }}>{targetAccount} · {selectedWorkspace?.name}</strong>
                  </div>
                  <div className="om-mig-row-plain">
                    <span className="om-mig-muted">本次导入</span>
                    <strong style={{ fontSize: 13 }}>{selectedItems.length} 个项目 · 共 {totalMb} MB</strong>
                  </div>
                  <div className="om-mig-row-plain">
                    <span className="om-mig-muted">自动跳过</span>
                    <span className="om-mig-badge">{scan.oversizedSkippedCount} 个超大工程（&gt;200 MB，留在本地）</span>
                  </div>
                </div>

                <p className="om-mig-muted" style={{ margin: 0 }}>
                  本次仅复制上云，不会删除你电脑里的原文件。
                </p>

                {(uploading || uploadPct > 0) && (
                  <div className="om-mig-card">
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13 }}>
                      <strong>{uploadMsg}</strong>
                      <span>{uploadPct}%</span>
                    </div>
                    <div className="om-mig-progress-track">
                      <div className="om-mig-progress-fill" style={{ width: `${uploadPct}%` }} />
                    </div>
                    {failedIds.length > 0 && (
                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <Button
                          type="button"
                          size="sm"
                          variant="primary"
                          onClick={() => void runUpload(failedIds)}
                        >
                          仅重试未完成的项目
                        </Button>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            {step === 4 && (
              <>
                <div className="om-mig-lead">
                  <h3 className="om-mig-lead-title">
                    已成功导入 {selectedItems.length} 个项目到「{selectedWorkspace?.name}」
                  </h3>
                  <p className="om-mig-muted" style={{ margin: 0 }}>
                    你电脑里的本地原文件完好保留，不会删除。为避免两边改重，旧桌面端列表已暂时折叠隐藏这批项目，随时可恢复显示。
                  </p>
                </div>

                <div className="om-mig-card">
                  <div className="om-mig-row">
                    <div>
                      <strong className="om-mig-section-title">
                        旧桌面端显示状态：{softHidden ? '已暂时隐藏' : '已恢复显示'}
                      </strong>
                      <div className="om-mig-muted">仅影响旧端列表显示，随时可切换，不删本地原件</div>
                    </div>
                    <Button type="button" size="sm" variant="secondary" onClick={() => void handleToggleSoftHide()}>
                      {softHidden ? '恢复旧端显示' : '重新隐藏'}
                    </Button>
                  </div>
                </div>

                <div className="om-mig-card">
                  <strong className="om-mig-section-title">需要撤回？</strong>
                  <div className="om-mig-row">
                    <div>
                      <strong style={{ fontSize: 13 }}>断开本次上传连接</strong>
                      <div className="om-mig-muted">停止后续上传权限，已导入云端的项目会保留</div>
                    </div>
                    <Button type="button" size="sm" variant="secondary" onClick={() => void handleRevokeAuth()}>
                      断开连接
                    </Button>
                  </div>
                  <div className="om-mig-row">
                    <div>
                      <strong style={{ fontSize: 13 }}>删除刚导入的云端副本</strong>
                      <div className="om-mig-muted">仅删除云端这批副本，绝不删你电脑本地文件</div>
                    </div>
                    <Button type="button" size="sm" variant="danger" onClick={() => setConfirmDeleteOpen(true)}>
                      删除云端副本
                    </Button>
                  </div>
                </div>

                {confirmDeleteOpen && (
                  <div className="om-mig-card-notice" role="alertdialog">
                    <strong className="om-mig-section-title">确认仅删除云端副本？</strong>
                    <p className="om-mig-muted" style={{ margin: 0 }}>
                      只清理刚才导入到云端的副本，绝对不会删除你电脑本地的任何原文件。
                    </p>
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                      <Button type="button" size="sm" variant="secondary" onClick={() => setConfirmDeleteOpen(false)}>取消</Button>
                      <Button type="button" size="sm" variant="danger" onClick={() => void handleConfirmDeleteCopies()}>确认删除云端副本</Button>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          <div className="om-mig-footer">
            <span className="om-mig-muted">
              {step === 2 ? `已选 ${selectedItems.length} 个项目 · 共 ${totalMb} MB` : ''}
            </span>
            <div className="om-mig-footer-actions">
              {step === 1 && <Button type="button" size="sm" variant="secondary" onClick={onClose}>取消</Button>}
              {step === 2 && (
                <>
                  <Button type="button" size="sm" variant="secondary" onClick={() => setStep(1)}>上一步</Button>
                  <Button type="button" size="sm" variant="primary" disabled={selectedItems.length === 0} onClick={() => setStep(3)}>
                    下一步
                  </Button>
                </>
              )}
              {step === 3 && (
                <>
                  <Button type="button" size="sm" variant="secondary" disabled={uploading} onClick={() => setStep(2)}>上一步</Button>
                  <Button type="button" size="sm" variant="primary" loading={uploading} onClick={() => void runUpload()}>
                    确认开始导入
                  </Button>
                </>
              )}
              {step === 4 && (
                <Button type="button" size="sm" variant="primary" onClick={onClose}>
                  查看已导入的项目
                </Button>
              )}
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
