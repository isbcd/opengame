/**
 * Frontend-to-Backend handoff adapter for OpenDesign Old Desktop -> Cloud Migration UI shell.
 *
 * TODO(backend): Replace `defaultMockMigrationAdapter` with real desktop-bridge / cloud API calls:
 * - checkAccountMatch: compare desktop client session identity vs current cloud web session
 * - scanLocalProjects: read desktop manifest (HTML/Deck editable, other archived, external dirs, excluded secrets)
 * - startMigrationUpload: chunked idempotent upload keyed by (sourceProjectId, sourceHash, workspaceId)
 * - revokeUploadAuth: revoke active desktop upload token without deleting already-verified cloud copies
 * - deleteCloudCopies: delete selected cloud copies only (never touches local disk)
 * - setLocalSoftHide: toggle local desktop soft-hide marker (never physically deletes local files)
 */

export type MigrationBucket = 'editable' | 'archived' | 'external_dir';

export interface ExternalDirFileItem {
  name: string;
  sizeMb: number;
  included: boolean;
}

export interface LocalMigrationItem {
  id: string;
  title: string;
  formatLabel: string;
  sizeMb: number;
  bucket: MigrationBucket;
  defaultSelected: boolean;
  /** Only populated for `external_dir` items; requires explicit user review of file list. */
  externalPath?: string;
  externalFiles?: ExternalDirFileItem[];
  skippedSensitiveFiles?: string[];
}

export interface MigrationWorkspaceOption {
  id: string;
  name: string;
  kind: 'personal' | 'team' | 'enterprise_locked';
  description: string;
  lockedReason?: string;
}

export interface AccountMatchResult {
  desktopEmail: string;
  cloudEmail: string;
  matched: boolean;
  localProjectCount: number;
}

export interface LocalScanResult {
  items: LocalMigrationItem[];
  workspaces: MigrationWorkspaceOption[];
  excludedSecretsCount: number;
  excludedSecretExamples: string[];
  oversizedSkippedCount: number;
}

export interface MigratedCloudItem {
  id: string;
  title: string;
  formatLabel: string;
  editable: boolean;
  workspaceName: string;
  sourceLabel: string;
  migratedAt: string;
  /** Optional sample for Fork collaboration preview */
  sharedByTeam?: boolean;
}

export interface CloudMigrationAdapter {
  checkAccountMatch(): Promise<AccountMatchResult>;
  scanLocalProjects(): Promise<LocalScanResult>;
  startMigrationUpload(params: {
    targetAccount: string;
    workspaceId: string;
    selectedIds: string[];
    simulateNetworkDrop?: boolean;
    onProgress?: (percent: number, message: string) => void;
  }): Promise<{ ok: boolean; uploadedIds: string[]; failedIds: string[] }>;
  revokeUploadAuth(): Promise<void>;
  deleteCloudCopies(ids: string[]): Promise<void>;
  setLocalSoftHide(hidden: boolean): Promise<void>;
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export const defaultMockMigrationAdapter: CloudMigrationAdapter = {
  async checkAccountMatch() {
    return {
      desktopEmail: 'personal@gmail.com',
      cloudEmail: 'qiqi@company.com',
      matched: false,
      localProjectCount: 14,
    };
  },

  async scanLocalProjects() {
    return {
      items: [
        {
          id: 'mig-html-landing',
          title: '官网首发落地页原型',
          formatLabel: 'HTML 原型',
          sizeMb: 12,
          bucket: 'editable',
          defaultSelected: true,
        },
        {
          id: 'mig-deck-q4',
          title: 'Q4 产品规划汇报 Deck',
          formatLabel: '网页型 Deck',
          sizeMb: 18,
          bucket: 'editable',
          defaultSelected: true,
        },
        {
          id: 'mig-html-onboarding',
          title: '新手引导落地页',
          formatLabel: 'HTML 原型',
          sizeMb: 9,
          bucket: 'editable',
          defaultSelected: true,
        },
        {
          id: 'mig-react-pricing',
          title: '订阅定价交互组件',
          formatLabel: 'React 组件（已安全备份）',
          sizeMb: 24,
          bucket: 'archived',
          defaultSelected: true,
        },
        {
          id: 'mig-svg-brand',
          title: '品牌规范与 SVG 图表资产包',
          formatLabel: '设计资产包（已安全备份）',
          sizeMb: 16,
          bucket: 'archived',
          defaultSelected: true,
        },
        {
          id: 'mig-ext-client-assets',
          title: '外部工作目录 ~/Desktop/client-assets',
          formatLabel: '外部目录（需二次确认文件列表）',
          sizeMb: 14,
          bucket: 'external_dir',
          defaultSelected: false,
          externalPath: '~/Desktop/client-assets',
          externalFiles: [
            { name: 'hero-banner.png', sizeMb: 4.2, included: true },
            { name: 'logo-light.svg', sizeMb: 0.3, included: true },
            { name: 'landing-copy.md', sizeMb: 0.1, included: true },
            { name: 'product-shots.zip', sizeMb: 9.4, included: true },
          ],
          skippedSensitiveFiles: ['.env.local', '.DS_Store'],
        },
      ],
      workspaces: [
        {
          id: 'ws-personal',
          name: '我的个人空间',
          kind: 'personal',
          description: '默认推荐 · 仅自己可见',
        },
        {
          id: 'ws-team-design',
          name: '设计团队空间',
          kind: 'team',
          description: '上传后团队全员按角色可见',
        },
        {
          id: 'ws-enterprise-locked',
          name: '公司受管空间',
          kind: 'enterprise_locked',
          description: '需管理员批准后才可迁入',
          lockedReason: '受管企业空间尚未开启云端迁移权限，请联系管理员批准。',
        },
      ],
      excludedSecretsCount: 4,
      excludedSecretExamples: ['.env', 'API Key', '登录 Token / Cookie', '本机 Coding Agent 配置与本地记忆'],
      oversizedSkippedCount: 1,
    };
  },

  async startMigrationUpload({ selectedIds, simulateNetworkDrop, onProgress }) {
    onProgress?.(20, '正在校验目标工作空间与去重指纹…');
    await delay(280);
    onProgress?.(55, `正在安全复制 ${selectedIds.length} 个项目到云端…`);
    await delay(320);
    if (simulateNetworkDrop && selectedIds.length > 0) {
      const failed = [selectedIds[selectedIds.length - 1]];
      const ok = selectedIds.slice(0, -1);
      onProgress?.(65, `网络中断：${ok.length} 个已完成，${failed.length} 个未完成（电脑原件完好）`);
      return { ok: false, uploadedIds: ok, failedIds: failed };
    }
    onProgress?.(100, '全部复制与校验完成');
    await delay(220);
    return { ok: true, uploadedIds: selectedIds, failedIds: [] };
  },

  async revokeUploadAuth() {
    await delay(120);
  },

  async deleteCloudCopies() {
    await delay(150);
  },

  async setLocalSoftHide() {
    await delay(100);
  },
};
