<!--
  OpenTV Cloud Phase 1 — Repo-Local Implementation Spec (for Lanes A–G Agents & Reviewers)
  Synced from Feishu Detailed Design: RSLcdNnJQoTEu5xFnVYcHBK2nEh (rev 77)
  Parent Plane Issue: OPEND-7738
  Prerequisite PRs (already open, CI green & Looper-approved):
    - core/amr#2222: OPENTV_PILOT_SERVICE_TOKEN / x-opentv-pilot-service-token / otv_ issuer + Lite model audit
    - infra/apps#2015: Fixed Test dual-image Helm chart, Karpenter opentv NodePool, GitOps, ALB, amr-pilot allowlist
  Note on table count & PR-0.5 alignment (0008_foundation_alignment.sql):
    - Migrations 0001–0008 enumerate 17 public business tables; treat server/db/migrations/0001–0008 and
      shared/cloud-contracts.ts as the authoritative schema contract.
    - Canonical canvas payload column is `tv_canvases.graph` (plus `node_positions` JSONB for drag coordinates);
      do NOT query a non-existent `nodes` column.
    - `tv_video_orders` enforces node+input active dedup via `tv_active_node_order(workspace_id, project_id,
      canvas_id, node_id, request_body_sha256)` (exception: `retry_reason = 'user_confirmed_regenerate'`).
    - `tv_quote_confirmations` carries `batch_id`, `input_fingerprint`, `execution_id`, `auth_user_id`, `revoked_at`;
      Worker verifies quote + live AMR membership before paid dispatch.
    - `tv_mcp_requests` scopes `tv_mcp_receipt` by `(workspace_id, project_id, COALESCE(canvas_id, ''), receipt_revision)`
      for `operation_kind = 'canvas_write'`.
    - `tv_adapt_sources.blob_sha256` and `tv_adapt_runs.project_id` are nullable (supporting text-story sources & zero-project runs).
    - `tv_auth_sessions.workspace_id` is nullable for first-login / no-default-workspace; OIDC supports HS256 & asymmetric JWS.
    - Shared cloud routes mounted under `/api/opentv/*`: `/projects`, `/assets`, `/generation`, `/materials`,
      `/adapt`, `/remake` (alias), `/3d/sculta`, `/pilot`, `/quotes`, `/interactive`, `/mcp`.
-->

# OpenDesign TV（nexu-io/opentv）上云一期详细实现设计

> **文档定位与已拍板基准（供资深后端评审 & 多 Agent 直接开干）**
> - **配套宏观 RFC**：《OpenDesign TV（nexu-io/opentv）上云技术方案（RFC）》（架构拓扑、业务取舍、产品局部图与 4 项评审定案均以该文档为准）。
> - **目标服务与数据面**：`nexu-io/opentv@cloud/main` 独立分支；部署 `tv-api` + tv-worker-gen（内置 30s Reconciler 巡检 + PG FOR UPDATE SKIP LOCKED，4 合 3 无独立 reconciler Workload）+ tv-worker-media（对标 opengame 双镜像 Chart：opentv-api + opentv-worker-media，统一单文件 deploy/Dockerfile.services 双 target，挂独立 opentv Karpenter NodePool）；独立 PostgreSQL 库名 **`opentv`** + Redis/BullMQ + S3（前缀 `ws/{workspaceId}/...`，**不接 Shelf**）。
> - **一期范围红线（已与 ****`OPEND-7738`**** PRD 全量拉齐）**：画布/DAG 生成、500MB 空间级分片直传、FFmpeg 拼片与中文硬字幕导出、云端 Pilot 唯一主会话流、**远程 Streamable HTTP ****`/mcp`**、**短剧改编（****`AdaptStudio`****，去 ****`yt-dlp`****）**、**3D 导演台（端侧 Three.js + 服务端零显卡 Sculta 白模）**、**分支互动剧（编辑/试玩/导出 + 无 Cookie 隔离域独立链接发布）**以及**单主壳层去双侧栏融合**全部进一期；仅砍纯本机独占能力（本地 H3/MLX、第三方 BYOK、本地 CLI Agent、本机目录挂载、语音伴侣）、旧版 v0 Remake 死代码（17 旧路由）与外站链接抓取（`yt-dlp`）。
> - **代码对照基准**：`nexu-io/opentv@main`、`nexu-io/open-design@cloud/main`（含 PR #9981–#9988 无状态 MCP 与 metering/pilot 鉴权）、`nexu-io/opengame@main`（BullMQ/Worker/AMR 内部信任链路）。

# 可执行 PostgreSQL DDL（0001–0007，共 16 张表）与核心并发 SQL

全部迁移脚本放在 `server/db/migrations/`，接入 `open-design#9966` 同款迁移序号唯一性 CI 门禁，在 **PR-0 一次性合入锁死**，后续并行泳道禁止再改表结构。

**6 处关键建模细节已吸收评审定案**：① `tv_canvases.node_positions` 独立于结构版本号，高频拖拽坐标不涨 `revision`，Worker 回写凭 `order_seq` 防旧单晚到覆盖新版本；② `tv_upload_sessions` 升级为空间级临时上传（`project_id` 可空），打通首页无项目先传参考视频再建画布；③ `tv_project_assets.blob_sha256` 可空 + `remote_cdn_url` 支持模板按需拉取；④ `tv_video_orders` 与 `tv_jobs` 新增 `submitting` 状态封堵 POST 后落 ID 前崩溃盲区；⑤ 新增 `tv_quote_confirmations` 强制落地 `OPEND-7744` 报价确认卡与并发重拍 ≤ 20% 封顶；⑥ 新增 `0007_tv_interactive.sql` 支撑互动剧与无 Cookie 隔离预览域发布。

## 0001：认证会话、项目与画布（3 张表）

```sql
-- 0001_tv_auth_and_projects.sql
CREATE TABLE IF NOT EXISTS tv_auth_sessions (
  id                  TEXT        PRIMARY KEY,
  token_hash          CHAR(64)    NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  auth_user_id        TEXT        NOT NULL,
  app_user_id         TEXT        NOT NULL,
  email               TEXT        NOT NULL DEFAULT '',
  name                TEXT,
  avatar_url          TEXT,
  active_workspace_id TEXT,
  credential_revision BIGINT      NOT NULL DEFAULT 1 CHECK (credential_revision > 0),
  id_token            TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at          TIMESTAMPTZ NOT NULL,
  revoked_at          TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_tv_auth_sessions_app_user
  ON tv_auth_sessions (app_user_id);
CREATE INDEX IF NOT EXISTS idx_tv_auth_sessions_expiry
  ON tv_auth_sessions (expires_at)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS tv_projects (
  id                  TEXT        PRIMARY KEY,
  workspace_id        TEXT        NOT NULL,
  created_by_user_id  TEXT        NOT NULL,
  name                TEXT        NOT NULL,
  description         TEXT        NOT NULL DEFAULT '',
  kind                TEXT        NOT NULL DEFAULT 'short-drama'
                                  CHECK (kind IN ('short-drama', 'comic-drama', 'video', 'interactive', 'custom')),
  aspect_ratio        TEXT        NOT NULL DEFAULT '16:9',
  active_canvas_id    TEXT,
  cover_asset_path    TEXT,
  source_template_id  TEXT,
  total_cost_usd      NUMERIC(12, 6) NOT NULL DEFAULT 0 CHECK (total_cost_usd >= 0),
  entities            JSONB       NOT NULL DEFAULT '[]'::jsonb,
  tags                JSONB       NOT NULL DEFAULT '[]'::jsonb,
  archived_take_usage JSONB       NOT NULL DEFAULT '[]'::jsonb,
  schema_version      INTEGER     NOT NULL DEFAULT 1,
  deleted_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_tv_projects_ws_id UNIQUE (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS idx_tv_projects_workspace_updated
  ON tv_projects (workspace_id, updated_at DESC)
  WHERE deleted_at IS NULL;

-- revision 使用自增 BIGINT，对外序列化为不透明字符串 revision::text
-- node_positions 与 viewport 独立存储：高频拖拽节点坐标与移动视口均走轻量 PATCH，绝不递增结构 revision
CREATE TABLE IF NOT EXISTS tv_canvases (
  id                  TEXT        PRIMARY KEY,
  workspace_id        TEXT        NOT NULL,
  project_id          TEXT        NOT NULL,
  name                TEXT        NOT NULL,
  nodes               JSONB       NOT NULL DEFAULT '[]'::jsonb,
  edges               JSONB       NOT NULL DEFAULT '[]'::jsonb,
  node_positions      JSONB       NOT NULL DEFAULT '{}'::jsonb,  -- { [nodeId]: { x, y } }
  viewport            JSONB,
  consistency_lock    JSONB,
  revision            BIGINT      NOT NULL DEFAULT 1 CHECK (revision > 0),
  schema_version      INTEGER     NOT NULL DEFAULT 1,
  deleted_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_tv_canvases_project
    FOREIGN KEY (workspace_id, project_id)
    REFERENCES tv_projects (workspace_id, id)
    ON DELETE CASCADE,
  CONSTRAINT uq_tv_canvases_ws_proj_id UNIQUE (workspace_id, project_id, id)
);

CREATE INDEX IF NOT EXISTS idx_tv_canvases_project_updated
  ON tv_canvases (workspace_id, project_id, updated_at DESC)
  WHERE deleted_at IS NULL;
```

## 0002：租户隔离 Blob、空间级临时上传、项目素材与物料/角色库（4 张表）

```sql
-- 0002_tv_blobs_uploads_assets_and_materials.sql
-- 按 (workspace_id, sha256) 严格隔离，彻底杜绝跨空间哈希探测，并支持引用计数 GC
CREATE TABLE IF NOT EXISTS tv_workspace_blobs (
  workspace_id        TEXT        NOT NULL,
  sha256              CHAR(64)    NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes          BIGINT      NOT NULL CHECK (size_bytes >= 0),
  mime_type           TEXT        NOT NULL,
  s3_key              TEXT        NOT NULL CHECK (s3_key = 'ws/' || workspace_id || '/blobs/' || sha256),
  probe_metadata      JSONB,
  ref_count           INTEGER     NOT NULL DEFAULT 0 CHECK (ref_count >= 0),
  zero_ref_since      TIMESTAMPTZ,
  gc_state            TEXT        NOT NULL DEFAULT 'active'
                                  CHECK (gc_state IN ('active', 'deleting')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, sha256)
);

CREATE INDEX IF NOT EXISTS idx_tv_workspace_blobs_gc
  ON tv_workspace_blobs (gc_state, zero_ref_since)
  WHERE ref_count = 0;

-- 空间级临时分片上传会话：project_id 可空（支撑从首页直接进短剧改编时无项目先上传，建项/绑定后再加 ref_count）
-- 过期且未绑定任何 project_asset / adapt_source 的临时上传由定时 GC 清理
CREATE TABLE IF NOT EXISTS tv_upload_sessions (
  id                  TEXT        PRIMARY KEY,
  workspace_id        TEXT        NOT NULL,
  project_id          TEXT        NULL,
  uploaded_by_user    TEXT        NOT NULL,
  filename            TEXT        NOT NULL,
  mime_type           TEXT        NOT NULL,
  size_bytes          BIGINT      NOT NULL CHECK (size_bytes >= 0),
  expected_sha256     CHAR(64)    NULL CHECK (expected_sha256 IS NULL OR expected_sha256 ~ '^[0-9a-f]{64}$'), -- 仅
  s3_upload_id        TEXT,
  status              TEXT        NOT NULL DEFAULT 'initiated'
                                  CHECK (status IN ('initiated', 'committed', 'bound', 'expired', 'aborted')),
  expires_at          TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '24 hours'),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tv_upload_sessions_gc
  ON tv_upload_sessions (status, expires_at)
  WHERE status IN ('initiated', 'committed');

-- blob_sha256 可空 + remote_cdn_url + CHECK：支持社区模板按需拉取（不阻塞新建项目）
CREATE TABLE IF NOT EXISTS tv_project_assets (
  id                  TEXT        PRIMARY KEY,
  workspace_id        TEXT        NOT NULL,
  project_id          TEXT        NOT NULL,
  relative_path       TEXT        NOT NULL,
  blob_sha256         CHAR(64)    NULL,
  remote_cdn_url      TEXT        NULL,
  filename            TEXT        NOT NULL,
  kind                TEXT        NOT NULL CHECK (kind IN ('image', 'video', 'audio', 'subtitle', 'model3d', 'other')),
  category            TEXT,
  role                TEXT,
  canvas_id           TEXT,
  node_id             TEXT,
  mime_type           TEXT        NOT NULL,
  size_bytes          BIGINT      NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  duration_sec        DOUBLE PRECISION,
  width               INTEGER,
  height              INTEGER,
  thumb_s3_key        TEXT,
  deleted_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_tv_assets_project
    FOREIGN KEY (workspace_id, project_id)
    REFERENCES tv_projects (workspace_id, id)
    ON DELETE CASCADE,
  CONSTRAINT fk_tv_assets_blob
    FOREIGN KEY (workspace_id, blob_sha256)
    REFERENCES tv_workspace_blobs (workspace_id, sha256)
    ON DELETE RESTRICT,
  CONSTRAINT chk_tv_assets_source
    CHECK ((blob_sha256 IS NOT NULL) OR (remote_cdn_url IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_tv_project_assets_path_active
  ON tv_project_assets (workspace_id, project_id, relative_path)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_tv_project_assets_project_kind
  ON tv_project_assets (workspace_id, project_id, kind, created_at DESC)
  WHERE deleted_at IS NULL;

-- 空间隔离的物料与角色定妆库（同时支撑 /api/materials、OD 全局资产库映射与 AdaptStudio /api/remake/library）
CREATE TABLE IF NOT EXISTS tv_materials (
  id                  TEXT        PRIMARY KEY,
  workspace_id        TEXT        NOT NULL,
  kind                TEXT        NOT NULL CHECK (kind IN ('character', 'scene', 'prop', 'cast', 'audio', 'other')),
  name                TEXT        NOT NULL,
  description         TEXT        NOT NULL DEFAULT '',
  tags                TEXT[]      NOT NULL DEFAULT '{}',
  blob_sha256         CHAR(64)    NOT NULL,
  thumb_s3_key        TEXT,
  metadata_json       JSONB       NOT NULL DEFAULT '{}'::jsonb,
  deleted_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_tv_materials_blob
    FOREIGN KEY (workspace_id, blob_sha256)
    REFERENCES tv_workspace_blobs (workspace_id, sha256)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_tv_materials_ws_kind
  ON tv_materials (workspace_id, kind, updated_at DESC)
  WHERE deleted_at IS NULL;
```

## 0003：整图 DAG 运行实例与统一异步任务表（2 张表）

```sql
-- 0003_tv_dag_and_jobs.sql
CREATE TABLE IF NOT EXISTS tv_dag_runs (
  id                  TEXT        PRIMARY KEY,
  workspace_id        TEXT        NOT NULL,
  project_id          TEXT        NOT NULL,
  canvas_id           TEXT        NOT NULL,
  triggered_by_user   TEXT        NOT NULL,
  quote_confirmation_id TEXT      NULL,
  scope               JSONB       NOT NULL DEFAULT '{}'::jsonb,
  graph_snapshot      JSONB       NOT NULL,
  status              TEXT        NOT NULL DEFAULT 'queued'
                                  CHECK (status IN ('queued', 'running', 'cancelling', 'completed', 'failed', 'cancelled')),
  total_nodes         INTEGER     NOT NULL DEFAULT 0 CHECK (total_nodes >= 0),
  completed_nodes     INTEGER     NOT NULL DEFAULT 0 CHECK (completed_nodes >= 0),
  failed_nodes        INTEGER     NOT NULL DEFAULT 0 CHECK (failed_nodes >= 0),
  cancelled_summary   JSONB,
  total_cost_usd      NUMERIC(12, 6) NOT NULL DEFAULT 0 CHECK (total_cost_usd >= 0),
  error               TEXT,
  started_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at         TIMESTAMPTZ,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_tv_dag_runs_canvas
    FOREIGN KEY (workspace_id, project_id, canvas_id)
    REFERENCES tv_canvases (workspace_id, project_id, id)
    ON DELETE CASCADE,
  CONSTRAINT uq_tv_dag_runs_ws_id UNIQUE (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS idx_tv_dag_runs_canvas_active
  ON tv_dag_runs (workspace_id, project_id, canvas_id, started_at DESC);

-- 统一异步任务表：覆盖画布节点/拼片/模板、Sculta 3D、互动剧渲染导出、以及 AdaptStudio 6 类长耗时作业
-- 新增 submitting 状态封堵 POST 后落库 ID 前的崩溃窗口；仅落不可变 AMR 归因信息，严禁落库用户 Bearer Token
CREATE TABLE IF NOT EXISTS tv_jobs (
  id                            TEXT        PRIMARY KEY,
  workspace_id                  TEXT        NOT NULL,
  project_id                    TEXT        NULL,
  canvas_id                     TEXT        NULL,
  dag_run_id                    TEXT        NULL,
  analysis_id                   TEXT        NULL,
  node_id                       TEXT        NULL,
  quote_confirmation_id         TEXT        NULL,
  kind                          TEXT        NOT NULL
                                            CHECK (kind IN (
                                              'node', 'workflow', 'stitch', 'extract-entities',
                                              'export', 'template-project', 'template-canvas',
                                              'asset-copy', 'asset-upload', 'pilot-run',
                                              'sculta-build', 'sculta-render',
                                              'interactive-render', 'interactive-export',
                                              'adapt_analyze', 'adapt_draft_script',
                                              'adapt_regenerate_suggestions', 'adapt_replan',
                                              'adapt_revise_shot', 'adapt_cast_generate'
                                            )),
  status                        TEXT        NOT NULL DEFAULT 'queued'
                                            CHECK (status IN (
                                              'queued', 'submitting', 'submitted', 'polling', 'running',
                                              'cancelling', 'completed', 'failed', 'cancelled',
                                              'skipped_upstream_failed'
                                            )),
  auth_user_id                  TEXT        NOT NULL,
  app_user_id                   TEXT        NOT NULL,
  amr_workspace_member_id       TEXT        NOT NULL,
  amr_workspace_role            TEXT        NOT NULL, -- 去掉写死 3 枚举 CHECK，兼容平台后续 5 级角色（commenter / viewer）
  amr_workspace_lifecycle_state TEXT        NOT NULL DEFAULT 'active',
  credential_revision           BIGINT      NOT NULL DEFAULT 1,
  submit_idempotency_key        TEXT        NOT NULL,
  media_fingerprint             CHAR(64),
  cancellable                   BOOLEAN     NOT NULL DEFAULT TRUE,
  seq                           BIGINT      NOT NULL DEFAULT 1 CHECK (seq > 0),
  progress                      INTEGER     NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  queue_ahead                   INTEGER,
  queue_reason                  TEXT        CHECK (queue_reason IS NULL OR queue_reason IN ('video_slot', 'workflow')),
  message                       TEXT,
  input_payload                 JSONB       NOT NULL DEFAULT '{}'::jsonb,
  result_payload                JSONB,
  output_s3_key                 TEXT,
  error_code                    TEXT,
  error_message                 TEXT,
  total_cost_usd                NUMERIC(12, 6) NOT NULL DEFAULT 0 CHECK (total_cost_usd >= 0),
  upstream_job_ids              TEXT[]      NOT NULL DEFAULT '{}',
  bullmq_job_id                 TEXT,
  worker_id                     TEXT,
  running_started_at            TIMESTAMPTZ,
  started_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at                   TIMESTAMPTZ,
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_tv_jobs_project
    FOREIGN KEY (workspace_id, project_id)
    REFERENCES tv_projects (workspace_id, id)
    ON DELETE CASCADE,
  CONSTRAINT fk_tv_jobs_dag_run
    FOREIGN KEY (workspace_id, dag_run_id)
    REFERENCES tv_dag_runs (workspace_id, id)
    ON DELETE SET NULL,
  CONSTRAINT uq_tv_jobs_ws_id UNIQUE (workspace_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_tv_jobs_ws_idemp
  ON tv_jobs (workspace_id, submit_idempotency_key);
CREATE INDEX IF NOT EXISTS idx_tv_jobs_project_started
  ON tv_jobs (workspace_id, project_id, started_at DESC)
  WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tv_jobs_dag_status
  ON tv_jobs (workspace_id, dag_run_id, status)
  WHERE dag_run_id IS NOT NULL;
```

## 0004：视频订单防重扣账本（1 张表 + 双部分唯一索引）

```sql
-- 0004_tv_video_orders.sql
-- 新增 submitting 状态 + request_body_sha256 + order_seq（解决 POST 后落 ID 前崩溃漏捞 + 乱序旧单覆盖）
CREATE TABLE IF NOT EXISTS tv_video_orders (
  id                  TEXT        PRIMARY KEY,
  order_seq           BIGSERIAL   NOT NULL,
  workspace_id        TEXT        NOT NULL,
  project_id          TEXT        NOT NULL,
  canvas_id           TEXT        NOT NULL,
  node_id             TEXT        NOT NULL,
  job_id              TEXT        NOT NULL,
  dag_run_id          TEXT,
  quote_confirmation_id TEXT      NULL,
  idempotency_key     TEXT        NOT NULL UNIQUE,
  input_hash          CHAR(64)    NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  request_body_sha256 CHAR(64)    NOT NULL CHECK (request_body_sha256 ~ '^[0-9a-f]{64}$'),
  media_fingerprint   CHAR(64)    NOT NULL CHECK (media_fingerprint ~ '^[0-9a-f]{64}$'),
  model_id            TEXT        NOT NULL,
  remote_task_id      TEXT,
  status              TEXT        NOT NULL DEFAULT 'queued'
                                  CHECK (status IN (
                                    'queued', 'submitting', 'submitted', 'polling', 'cancelling',
                                    'completed', 'failed', 'cancelled', 'skipped_upstream_failed'
                                  )),
  wait_timed_out      TEXT        CHECK (wait_timed_out IS NULL OR wait_timed_out IN ('timeout', 'needs_reconciliation')),
  unconfirmed_polls   INTEGER     NOT NULL DEFAULT 0 CHECK (unconfirmed_polls >= 0),
  paid_asset_saved    BOOLEAN     NOT NULL DEFAULT FALSE,
  output_asset_id     TEXT,
  actual_cost_usd     NUMERIC(12, 6) CHECK (actual_cost_usd IS NULL OR actual_cost_usd >= 0),
  take_payload        JSONB       NOT NULL DEFAULT '{}'::jsonb,
  lease_owner         TEXT,
  lease_expires_at    TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at         TIMESTAMPTZ,
  CONSTRAINT fk_tv_video_orders_canvas
    FOREIGN KEY (workspace_id, project_id, canvas_id)
    REFERENCES tv_canvases (workspace_id, project_id, id)
    ON DELETE CASCADE,
  CONSTRAINT fk_tv_video_orders_job
    FOREIGN KEY (workspace_id, job_id)
    REFERENCES tv_jobs (workspace_id, id)
    ON DELETE CASCADE
);

-- 防重扣部分唯一索引 #1：含 submitting，POST 前即锁死，同输入未终态前物理上只允许 1 条活跃订单
CREATE UNIQUE INDEX IF NOT EXISTS uq_tv_video_orders_active_node
  ON tv_video_orders (workspace_id, project_id, canvas_id, node_id, input_hash)
  WHERE status IN ('queued', 'submitting', 'submitted', 'polling', 'cancelling');

-- 防重扣部分唯一索引 #2：上游 remote_task_id 空间内唯一映射
CREATE UNIQUE INDEX IF NOT EXISTS uq_tv_video_orders_remote_task
  ON tv_video_orders (workspace_id, remote_task_id)
  WHERE remote_task_id IS NOT NULL;

-- 30s Reconciler 扫描索引：覆盖 submitting，彻底封堵「上游已接单但本地未写 ID 即崩溃」的盲区
CREATE INDEX IF NOT EXISTS idx_tv_video_orders_reconcile
  ON tv_video_orders (status, lease_expires_at)
  WHERE status IN ('submitting', 'submitted', 'polling', 'cancelling');
```

## 0005：远程 /mcp 凭证单飞锁与 OPEND-7744 报价确认卡（3 张表）

```sql
-- 0005_tv_mcp_pilot_and_quote_gate.sql
-- 1) 远程 MCP 凭证与单飞锁（对齐 open-design#9982 / #9983）
CREATE TABLE IF NOT EXISTS tv_mcp_credentials (
  id                  TEXT        PRIMARY KEY,
  workspace_id        TEXT        NOT NULL,
  project_id          TEXT        NOT NULL,
  created_by_user_id  TEXT        NOT NULL,
  token_hash          CHAR(64)    NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  label               TEXT        NOT NULL DEFAULT '',
  scopes              TEXT[]      NOT NULL DEFAULT '{project.read,project.write}',
  expires_at          TIMESTAMPTZ NOT NULL,
  revoked_at          TIMESTAMPTZ,
  last_used_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_tv_mcp_cred_project
    FOREIGN KEY (workspace_id, project_id)
    REFERENCES tv_projects (workspace_id, id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_tv_mcp_cred_project
  ON tv_mcp_credentials (workspace_id, project_id)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS tv_mcp_requests (
  id                  TEXT        PRIMARY KEY,
  workspace_id        TEXT        NOT NULL,
  project_id          TEXT        NOT NULL,
  request_id          TEXT        NOT NULL,
  tool_name           TEXT        NOT NULL,
  status              TEXT        NOT NULL CHECK (status IN ('in_flight', 'completed', 'failed')),
  response_payload    JSONB,
  expires_at          TIMESTAMPTZ NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_tv_mcp_req_idemp UNIQUE (workspace_id, project_id, request_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_tv_mcp_req_singleflight
  ON tv_mcp_requests (workspace_id, project_id)
  WHERE status = 'in_flight';

-- 2) OPEND-7744 弹性四步批次报价确认卡服务端硬校验账本
-- 绑定空间 + 项目 + 批次 + 输入版本指纹；改设定指纹变更则旧卡自动失效；并发重拍原子预占封顶 <= 基准费用 20%
CREATE TABLE IF NOT EXISTS tv_quote_confirmations (
  id                    TEXT           PRIMARY KEY,
  workspace_id          TEXT           NOT NULL,
  project_id            TEXT           NOT NULL,
  canvas_id             TEXT           NOT NULL,
  batch_id              TEXT           NOT NULL,
  input_fingerprint     CHAR(64)       NOT NULL CHECK (input_fingerprint ~ '^[0-9a-f]{64}$'),
  base_cost_usd         NUMERIC(12, 6) NOT NULL CHECK (base_cost_usd >= 0),
  retake_budget_cap_usd NUMERIC(12, 6) NOT NULL CHECK (retake_budget_cap_usd >= 0), -- 服务端强制 = ROUND(base_cost_usd * 0.20, 6)
  retake_spent_usd      NUMERIC(12, 6) NOT NULL DEFAULT 0 CHECK (retake_spent_usd >= 0 AND retake_spent_usd <= retake_budget_cap_usd),
  status                TEXT           NOT NULL DEFAULT 'pending'
                                       CHECK (status IN ('pending', 'confirmed', 'executed', 'invalidated', 'expired')),
  confirmed_by_user_id  TEXT,
  confirmed_at          TIMESTAMPTZ,
  executed_run_id       TEXT,          -- 重复确认幂等返回同一执行单，绝不二次派发
  expires_at            TIMESTAMPTZ    NOT NULL,
  created_at            TIMESTAMPTZ    NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ    NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_tv_quote_project
    FOREIGN KEY (workspace_id, project_id)
    REFERENCES tv_projects (workspace_id, id)
    ON DELETE CASCADE,
  CONSTRAINT uq_tv_quote_batch_fp UNIQUE (workspace_id, project_id, batch_id, input_fingerprint)
);
```

## 0006：短剧改编 AdaptStudio（2 张表，严格按空间隔离）

```sql
-- 0006_tv_adapt.sql（短剧改编 AdaptStudio 一期回归）
-- 严格按 workspace_id 隔离，/adapt/lookup 去重与媒体清单绝不跨空间泄露
CREATE TABLE IF NOT EXISTS tv_adapt_sources (
  id                      TEXT        NOT NULL,   -- analysisId (^[a-zA-Z0-9_-]{4,80}$)
  workspace_id            TEXT        NOT NULL,
  owner_member_id         TEXT        NOT NULL,
  source_key              TEXT        NOT NULL,   -- fingerprint({ fileHash, sampleId, videoUrl, storyText, startSec, endSec })
  source_kind             TEXT        NOT NULL CHECK (source_kind IN ('upload', 'direct_url', 'sample', 'story_text')),
  source_title            TEXT        NOT NULL DEFAULT '',
  aspect_ratio            TEXT        NOT NULL DEFAULT '9:16' CHECK (aspect_ratio IN ('9:16', '16:9', '1:1')),
  duration_sec            DOUBLE PRECISION,
  source_blob_sha256      CHAR(64)    NULL,
  contact_sheet_sha256    CHAR(64)    NULL,
  analysis_json           JSONB       NOT NULL,   -- 原 analysis.json
  aliases_json            JSONB       NOT NULL DEFAULT '[]'::jsonb,
  suggestion_batches_json JSONB       NOT NULL DEFAULT '[]'::jsonb,
  media_manifest_json     JSONB       NOT NULL DEFAULT '{}'::jsonb, -- filename -> { blobSha256, contentType }
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT uq_tv_adapt_sources_ws_key UNIQUE (workspace_id, source_key),
  CONSTRAINT fk_tv_adapt_source_blob
    FOREIGN KEY (workspace_id, source_blob_sha256)
    REFERENCES tv_workspace_blobs (workspace_id, sha256)
    ON DELETE RESTRICT,
  CONSTRAINT fk_tv_adapt_sheet_blob
    FOREIGN KEY (workspace_id, contact_sheet_sha256)
    REFERENCES tv_workspace_blobs (workspace_id, sha256)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_tv_adapt_sources_ws_updated
  ON tv_adapt_sources (workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS tv_adapt_runs (
  workspace_id    TEXT        NOT NULL,
  analysis_id     TEXT        NOT NULL,
  run_id          TEXT        NOT NULL,           -- ^[a-zA-Z0-9_-]{4,80}$
  revision        INTEGER     NOT NULL DEFAULT 1 CHECK (revision >= 1),
  adapted_title   TEXT        NOT NULL DEFAULT '',
  genre_tag       TEXT        NOT NULL DEFAULT '',
  suggestion_id   TEXT,
  draft_json      JSONB       NOT NULL,           -- 原 draft.json
  workflow_json   JSONB,                          -- 原 workflow.json（build-workflow 后写入）
  project_id      TEXT        NULL,               -- 建画布后回填，软关联 tv_projects
  canvas_id       TEXT        NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, analysis_id, run_id),
  CONSTRAINT fk_tv_adapt_runs_source
    FOREIGN KEY (workspace_id, analysis_id)
    REFERENCES tv_adapt_sources (workspace_id, id)
    ON DELETE CASCADE,
  CONSTRAINT fk_tv_adapt_runs_project
    FOREIGN KEY (workspace_id, project_id)
    REFERENCES tv_projects (workspace_id, id)
    ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_tv_adapt_runs_updated
  ON tv_adapt_runs (workspace_id, analysis_id, updated_at DESC);
```

## 0007：分支互动剧与无 Cookie 隔离预览域发布（2 张表）

```sql
-- 0007_tv_interactive.sql（分支互动剧一期回归 + 无 Cookie 隔离预览域发布）
CREATE TABLE IF NOT EXISTS tv_interactive_stories (
  id                  TEXT        PRIMARY KEY,
  workspace_id        TEXT        NOT NULL,
  project_id          TEXT        NOT NULL,
  title               TEXT        NOT NULL,
  document_json       JSONB       NOT NULL,       -- InteractiveStoryDocument
  revision            BIGINT      NOT NULL DEFAULT 1 CHECK (revision > 0),
  deleted_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_tv_interactive_project
    FOREIGN KEY (workspace_id, project_id)
    REFERENCES tv_projects (workspace_id, id)
    ON DELETE CASCADE,
  CONSTRAINT uq_tv_interactive_ws_id UNIQUE (workspace_id, project_id, id)
);

CREATE INDEX IF NOT EXISTS idx_tv_interactive_stories_proj
  ON tv_interactive_stories (workspace_id, project_id, updated_at DESC)
  WHERE deleted_at IS NULL;

-- 互动剧独立链接发布记录：产物托管于无 Cookie 隔离预览域（照抄 open-design 隔离域防同源 XSS）
CREATE TABLE IF NOT EXISTS tv_interactive_releases (
  id                  TEXT        PRIMARY KEY,
  workspace_id        TEXT        NOT NULL,
  project_id          TEXT        NOT NULL,
  story_id            TEXT        NOT NULL,
  slug                TEXT        NOT NULL UNIQUE, -- 隔离域路径 https://<isolated-preview-host>/i/<slug>/
  s3_prefix           TEXT        NOT NULL,        -- 静态 index.html + 冻结素材包前缀
  status              TEXT        NOT NULL DEFAULT 'published'
                                  CHECK (status IN ('published', 'paused', 'revoked')),
  published_by_user   TEXT        NOT NULL,
  published_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_tv_release_story
    FOREIGN KEY (workspace_id, project_id, story_id)
    REFERENCES tv_interactive_stories (workspace_id, project_id, id)
    ON DELETE CASCADE
);
```

## 核心并发 SQL：用户整页乐观锁 vs Worker 节点级行锁局部 Patch

```sql
-- (a) 高频拖拽节点坐标轻量保存（PATCH /api/projects/:id/canvases/:cid/positions）
-- 仅更新 node_positions JSONB，绝不递增结构 revision，彻底消除与 10 镜头并发回写的 409 冲突
UPDATE tv_canvases
SET
  node_positions = node_positions || $4::jsonb,
  updated_at     = NOW()
WHERE workspace_id = $1
  AND project_id   = $2
  AND id           = $3
  AND deleted_at   IS NULL
RETURNING revision::text AS revision, updated_at;

-- (b) 结构性画布乐观锁保存（PUT /api/projects/:id/canvases/:cid）
UPDATE tv_canvases
SET
  name             = COALESCE($5, name),
  nodes            = COALESCE($6, nodes),
  edges            = COALESCE($7, edges),
  viewport         = COALESCE($8, viewport),
  consistency_lock = COALESCE($9, consistency_lock),
  revision         = revision + 1,
  updated_at       = NOW()
WHERE workspace_id = $1
  AND project_id   = $2
  AND id           = $3
  AND deleted_at   IS NULL
  AND revision     = $4::bigint
RETURNING id, project_id, name, nodes, edges, node_positions, viewport, consistency_lock,
          revision::text AS revision, created_at, updated_at;
-- 影响 0 行：不存在返 404；revision 不符返 409 canvas_revision_conflict（带 currentRevision）

-- (c) Worker 节点级 SELECT ... FOR UPDATE + 乱序保护局部 Patch
-- 若当前写入订单 order_seq < 节点已生效的 activeOrderSeq（旧单晚到），仅追加 takes / takeHistory，绝不切换 activeTakeIndex 与主输出
BEGIN;
SET LOCAL lock_timeout = '3s';
WITH target AS (
  SELECT
    c.id,
    c.revision,
    (elem.ord - 1) AS node_idx,
    COALESCE((elem.node_obj->'data'->>'activeOrderSeq')::bigint, 0) AS cur_order_seq
  FROM tv_canvases c
  CROSS JOIN LATERAL jsonb_array_elements(c.nodes) WITH ORDINALITY AS elem(node_obj, ord)
  WHERE c.workspace_id = $1
    AND c.project_id   = $2
    AND c.id           = $3
    AND c.deleted_at   IS NULL
    AND elem.node_obj->>'id' = $4
  FOR UPDATE OF c
)
UPDATE tv_canvases c
SET
  nodes = jsonb_set(
    c.nodes,
    ARRAY[t.node_idx::text, 'data'],
    CASE
      WHEN $6::bigint >= t.cur_order_seq THEN
        (c.nodes -> t.node_idx::int -> 'data') || $5::jsonb || jsonb_build_object('activeOrderSeq', $6::bigint)
      ELSE
        jsonb_set(
          c.nodes -> t.node_idx::int -> 'data',
          ARRAY['takes'],
          COALESCE(c.nodes -> t.node_idx::int -> 'data' -> 'takes', '[]'::jsonb) || $7::jsonb,
          true
        )
    END,
    false
  ),
  revision   = c.revision + 1,
  updated_at = NOW()
FROM target t
WHERE c.id = t.id
RETURNING c.revision::text AS revision, (c.nodes -> t.node_idx::int) AS patched_node;
COMMIT;

-- (d) OPEND-7744 质检并发重拍原子额度预占（硬封顶 <= 基准费用 20%）
UPDATE tv_quote_confirmations
SET
  retake_spent_usd = retake_spent_usd + $4::numeric,
  updated_at       = NOW()
WHERE id = $1
  AND workspace_id = $2
  AND status IN ('confirmed', 'executed')
  AND input_fingerprint = $3
  AND retake_spent_usd + $4::numeric <= retake_budget_cap_usd
RETURNING retake_spent_usd, retake_budget_cap_usd;
-- 返回 0 行即拒绝重拍（402/409 RETAKE_BUDGET_EXCEEDED），并发多请求严格受行锁保护
```

# 后台 Worker / Reconciler 与 Pilot 凭证链路（实锤方案）

对照 `opengame@main`（`src/services/opendesign-adapter.ts:338-371,925-1066`）与 `open-design@cloud/main`（`apps/cloud-api/src/auth/metering.ts:102-232`、`pilot.ts:12-226`、`amr-authority.ts:18-143`）真实实现，彻底解决「不落库用户 Token，后台仍能续查/出片/计费」的核心闭环：

> **安全铁律（严禁违背）**
> - **零落库**：用户的 `amrBearerToken` 与浏览器 OIDC Cookie 严禁写入 PostgreSQL、Redis 队列载荷、S3 或日志。
> - **严禁混传 Authorization 头**：走 AMR 内部信任链路（`x-internal-token`）时，**绝对不能附带 `Authorization: Bearer ...`**。AMR 优先解析 `Authorization` 头，混传会错走用户 Key 分支导致 401/403 或计费归属错误。
> - **302 下载剥离内部头**：拉取视频成片 `/content` 时使用 `redirect: 'manual'`，拿到 302 `Location` 后跟跳下载，**必须剥离 `x-internal-token` 与 `Authorization`**，避免内部密钥泄露给对象存储/外部 CDN。

## 链路 A（媒体生成 / LLM / 轮询 / 崩溃续查）：AMR Internal Upstream-Trust

1. **入队落归因（`tv-api`）**：验 OIDC Cookie 并查 AMR（`GET /api/internal/identity/{authUserId}?workspaceId={workspaceId}`），确认成员有效且 `effectiveWriteAccess === 'writable'` 后，将不可变归因字段（`auth_user_id` / `app_user_id` / `workspace_id` / `amr_workspace_member_id` / `amr_workspace_role` / `amr_workspace_lifecycle_state` / `credential_revision` / `submit_idempotency_key` / `media_fingerprint`）写入 `tv_jobs`。
2. **派发/重试前复核（tv-worker-gen 及其内置 30s 巡检）**：每次调 AMR 扣费前，复查 `tv_auth_sessions` 未吊销且复核 AMR 成员仍有效（Redis 缓存 TTL ≤ 60s）；若用户已被移出 Workspace，直接置 `WORKSPACE_FORBIDDEN` 失败，**绝不发起付费调用**。
3. **请求头格式**：

```http
# 视频下单与回执查重必须直连 vela-api（AMR_API_INTERNAL_URL）；vela-link 公开媒体路由未挂载 fingerprint 查重接口
x-internal-token: <AMR_INTERNAL_TOKEN>
x-vela-workspace-id: <job.workspace_id>
x-workspace-team-id: <job.workspace_id>
x-workspace-member-id: <job.amr_workspace_member_id>
x-workspace-role: <job.amr_workspace_role>
x-workspace-lifecycle-state: <job.amr_workspace_lifecycle_state>
Idempotency-Key: <job.submit_idempotency_key>
Accept: application/json
# 说明：AMR 内部媒体转发实际按 x-workspace-team-id / x-workspace-member-id / x-workspace-role 归因（不读取 x-opendesign-user-id）
# 严禁携带 Authorization: Bearer！AMR 优先解析 Authorization 会错走到用户 Key 分支导致 401/403 或记错账
```

1. **崩溃/超时回执查重（防二次下单扣费）**：若首次提交遭遇 502/503/504 或 Worker 在落库 `remote_task_id` 前崩溃，Reconciler 必须用同一 `Idempotency-Key` 直连 vela-api（AMR_API_INTERNAL_URL，vela-link 未挂载此接口）查 GET /api/v1/media/videos/tasks?fingerprint= 拿回执，**严禁换新 Key 重新 POST 下单**。

> **Lite 模型实测前置门禁（回应评审）**：AMR `resources/auth.ts` 在内部信任分支只生成空间与成员身份，`media/model-catalog.ts` 会过滤 **HappyWan Lite**、**Nano Banana 3 Lite**。若一期保留这两款 Lite 模型，PR-0 / 泳道 B 动工前必须先用同一用户+同一空间实测对照「模型列表 → 报价 → Worker 下单 → 最终扣费归属」：若 AMR 需放开内部信任对 Lite 模型的可见性或需单独透传用户态字段，先提 AMR 配套改动并验证通过再锁链路。

## 链路 B（云端 Pilot AI 导演）：Scoped Pilot Grant Lease（`amr-grant-*`）

- 使用独立服务密钥 OPENTV_PILOT_SERVICE_TOKEN（请求头 x-opentv-pilot-service-token，一期给 core/amr 提小 PR 新增独立密钥与 issuer，严禁复用 OpenDesign 密钥；基建单同步在 amr-pilot 的 PILOT_OUTBOUND_HOSTS 加 OpenTV 域名并放行 opentv ↔ nexu 双向 NetworkPolicy）向 AMR 申请单轮短效 `amr-grant-*` 凭证（`POST /api/internal/pilot/authorizations`）。
- 若需跨步骤暂存，使用 `TV_PILOT_SEAL_SECRET` 做 AES-256-GCM 密文封装，50% TTL 续租；任务完成、用户取消、登出或被移出 Workspace（`credential_revision` 变化）时立刻吊销并拒绝写回画布。

# 全量接口改造清单（129 主路由 + 36 Remake 路由）

## 原路径原返回保留（server/index.ts，保 web/src/api/client.ts 最小改动）

| **业务域** | **保留路由（`server/index.ts` 行号）** | **云端实现切换点** |
|-|-|-|
| 健康与元数据 | `GET /health` (L549), `/update-readiness` (L545), `/github-stars` (L565), `/tracking/config` (L573), `/runtime-config` (L3570), `/pricing/go` (L3583), `/pricing/config` (L3584) | `/runtime-config` 下发 `cloudFeatures`；`/health` 探测 PG + Redis + S3 |
| SSE 事件流 | `GET /events` (L598) | 订阅 Redis `tv:events:ws:{wsId}:proj:{projectId}` 与 Adapt 事件频道，替换单机内存 eventBus |
| 项目管理 | `GET/POST /projects` (L685/691), `GET/PATCH/PUT/DELETE /projects/:id` (L831/856/857/952), `POST .../extract-entities` (L924) | 强制 `workspace_id` 过滤；软删并事务扣减 `tv_workspace_blobs.ref_count` |
| 画布编辑 | `GET/POST /projects/:id/canvases` (L1016/1022), `GET/PUT/DELETE .../canvases/:cid` (L1053/1108/1167), `POST .../duplicate` (L1153) | `PUT` 走 `revision = $4::bigint` 乐观锁，冲突返 409；仅改 viewport 不涨版本 |
| 素材与媒体 | `GET /assets` (L1187), `GET/POST/DELETE /projects/:id/assets` (L1195/1233/1370), `POST .../assets/copy` (L1204), `GET .../captions.vtt` (L1396), `/thumb` (L1398), `/file` (L1400), `/media/probe` (L1481) | `/file`、`/thumb` 验租户后 302 跳转 900s（15 分钟）S3 Presigned GET（并补前端长视频播放期 403 自动续签）（模板未落盘时回落 `remote_cdn_url`）；/probe 读 probe_metadata；音视频与图片标签 先调 POST /api/assets/sign 换短效签名 URL 再加载（不依赖自定义 Header）；HEAD 请求直接返 200/404 存在性，绝不返 302（兼容宿主 transport.ts 的 redirect: error） |
| 提示词与模型 | `POST /prompt/optimize` (L859), `/prompt/translate` (L902), `GET /providers` (L2449), `/providers/:id/text-target` (L2444), `GET /models` (L2477), `POST /models/estimate` (L2482) | 走 AMR `x-internal-token` + Workspace 归因头，仅暴露 OpenDesign 网关模型 |
| 生成与拼片 | `POST .../video-orders/:orderId/recover` (L1573), `.../run-review` (L1599), `.../nodes/:nid/run` (L1608), `.../nodes/:nid/takes/:index` (L1650), `.../canvases/:cid/run` (L1679), `.../canvases/:cid/stitch` (L1727) | 事务落库 `tv_dag_runs` / `tv_jobs` / `tv_video_orders` 后入 BullMQ（返 202） |
| 任务查询 | `GET /jobs` (L2249), `GET /jobs/:jid` (L2263), `GET /jobs/:jid/download` (L2270), `POST /jobs/:jid/cancel` (L2275) | `/download` 签 900s（15 分钟）Presigned GET；`/cancel` 对已下单视频置 `cancelling` |
| 模板与物料 | `GET /templates*` (L2284/2301/2306), `POST/DELETE /templates` (L2312/2327), `POST .../from-template` (L2332/2370), `GET/POST/DELETE /materials` (L2421/2428/2437) | 模板清单走 Redis 缓存 + `remote_cdn_url` 按需落盘；物料落 `tv_materials` 按空间隔离 |
| 账户/计费/MCP | `GET /analytics/usage` (L2414), `GET /account/status` (L2491), `/account/balance` (L2499), `POST /account/workspace` (L2543), `GET/PATCH /settings` (L2721/2726), `/billing/*` (recharge.ts), `GET /mcp/config` (L3401) | OIDC Session + AMR 权限账务；`/mcp/config` 返回云端远程 Streamable HTTP `/mcp` 地址 |

## 云端新增路由与核心 TS 契约

```typescript
// 1. Auth & Workspace（/auth/*, /api/workspaces/*）
export interface AuthSessionResponse {
  authenticated: boolean;
  mode: 'oidc';
  user?: { authUserId: string; appUserId: string; email: string; name?: string; avatarUrl?: string };
  activeWorkspaceId?: string;
}

// 2. 空间级 500MB 分片 S3 直传（projectId 可空，解决首页直接进短剧改编无项目先上传）
// POST /api/uploads/init  |  POST /api/uploads/:uploadId/commit
export interface InitUploadRequest {
  projectId?: string;     // 可选：无项目先上传（AdaptStudio 首页）留空，建项/绑定时再挂载
  filename: string;
  mimeType: string;
  sizeBytes: number;      // <= OPENTV_UPLOAD_MAX_BYTES（默认 500MiB，环境变量可配）
  sha256?: string;        // 可选：仅
  category?: string;
  role?: string;
  canvasId?: string;
  nodeId?: string;
}
export interface InitUploadResponse {
  deduplicated: boolean;
  uploadId?: string;
  blobSha256?: string;
  asset?: unknown;
  partSizeBytes?: number; // OPENTV_UPLOAD_PART_BYTES（默认 10MiB）
  parts?: Array<{ partNumber: number; putUrl: string; expiresAt: string }>;
}

// 3. 媒体短效签名换取（解决 <video src>/<img src> 带不了自定义 Header）+ HEAD 存在性直返 200/404 不返 302
// POST /api/assets/sign  -> { urls: Record<assetPathOrId, { url: string; expiresAt: string }> }
// HEAD /api/projects/:id/assets/*/file  -> 直接返 200 (Content-Length / Content-Type) 或 404，绝不返 302

// 4. 画布高频节点坐标保存（不涨结构 revision）
// PATCH /api/projects/:id/canvases/:cid/positions  { positions: Record<nodeId, { x: number; y: number }> }

// 5. OPEND-7744 弹性四步批次报价确认卡服务端硬校验
// POST /api/projects/:id/quote-confirmations       （生成/更新批次报价与 inputFingerprint）
// POST /api/projects/:id/quote-confirmations/:qid/confirm  （幂等确认，返回 executedRunId）

// 6. 3D 导演台 Sculta（4 路由，build/render 走 tv-worker-media 异步 Job）
// GET /api/3d/sculta/status | GET /api/3d/sculta/presets
// POST /api/projects/:id/3d/sculta/build | POST /api/projects/:id/3d/sculta/render

// 7. 分支互动剧（19 路由 + 无 Cookie 隔离预览域发布）
// GET /api/interactive/templates | GET /api/interactive/stories | CRUD /api/projects/:id/interactive/*
// POST /api/projects/:id/interactive/:storyId/publish -> { slug, isolatedPreviewUrl }（托管于无 Cookie 隔离域）

// 8. 远程 Streamable HTTP /mcp 与项目级 PAT 管理
// POST|GET /api/projects/:id/mcp-tokens  |  DELETE /api/projects/:id/mcp-tokens/:credentialId
// POST|GET|DELETE /api/opentv/mcp（无状态 Streamable HTTP JSON-RPC 2.0；固定挂 /api/opentv/mcp 避开统一站点根路径 /mcp 留给 Motion；反代前缀统一为 /api/opentv/*；一期独立域 + 独立 OIDC 薄封装，不绑死 od-platform 统一会话改造）
```

## 短剧改编 AdaptStudio（server/remake/routes.ts 共 36 条：保留 19 条、删除 17 条旧 v0）

| **路由** | **执行模式** | **云端实现与租户隔离约束** |
|-|-|-|
| `GET /remake/capabilities`  <br/>`GET /remake/samples`  <br/>`GET /remake/sample-media/:id/:kind` | 同步（`tv-api`） | `capabilities` 返回 `{ ytDlp: false, directMp4Url: true, s3DirectUpload: true, asyncJobs: true }`；内置样片 302 跳转公共 CDN/S3 |
| `GET /remake/library`  <br/>`GET /remake/library/:itemId/image` | 同步（`tv-api`） | 查 `tv_materials WHERE workspace_id = $ws AND kind = 'cast'`，图片验权后 302 签发 S3 Presigned GET，**严禁跨空间读取** |
| `POST /remake/cast/generate` | **异步 Job #1**  <br/>202 → `tv-worker-gen` | 入队 `adapt_cast_generate`；Worker 走 AMR `x-internal-token` 生图，落 `tv_workspace_blobs` + `tv_materials`（带 `workspace_id`） |
| `GET /remake/adapt/sessions`  <br/>`POST /remake/adapt/lookup`  <br/>`GET /remake/adapt/:analysisId`  <br/>`POST .../runs/:runId/duplicate`  <br/>`PATCH /remake/adapt/:analysisId/draft`  <br/>`GET .../media/:filename` | 同步（`tv-api`） | 全部读写 `tv_adapt_sources` / `tv_adapt_runs` 且强制 `WHERE workspace_id = $ws`；`/adapt/lookup` 仅在同空间按 `source_key` 查重复用；`/media/:filename` 校验 `media_manifest_json` 后 302 S3 Presigned GET |
| `POST /remake/adapt/:analysisId/upload-cast`  <br/>`POST /remake/adapt/build-workflow` | 同步（`tv-api`） | `upload-cast` 改为接收 S3 直传后的 `blobSha256` 绑定进 `media_manifest_json`；`build-workflow` 直接在同空间创建 `tv_projects` + `tv_canvases` 并回填 `tv_adapt_runs`，100% 复用一期画布引擎 |
| `POST /remake/adapt/analyze` | **异步 Job #2**  <br/>202 → `media` → `gen` | 接收 `blobSha256`（S3 直传）/ `sampleId` / `storyText` / `videoUrl`（仅直链 MP4/MOV/WebM，抖音/B站等外站页直接返 `422 EXTERNAL_SITE_UNSUPPORTED`）。MP4 直链下载（复用 `url-ingest.ts:resolvePublicUrl` 防 SSRF）与 FFmpeg 抽帧/拼接触图全部在 `tv-worker-media` 跑，严禁经 `tv-api` 内存；抽帧完成后交 `tv-worker-gen` 跑 VLM/LLM 拆解写 `tv_adapt_sources`。同空间缓存命中时直接 200 同步返回 |
| `POST .../regenerate-suggestions`  <br/>`POST /remake/adapt/revise-shot`  <br/>`POST /remake/adapt/replan`  <br/>`POST /remake/adapt/draft-script` | **异步 Job #3–#6**  <br/>202 → `tv-worker-gen` | 源码超时配置 95s–210s，统一套一期 BullMQ 异步 Job + SSE/轮询防过 ALB 60s 断连；Worker 走 AMR `x-internal-token` 调 Link LLM 并回写 `tv_adapt_sources` / `tv_adapt_runs` / `tv_jobs.result_payload` |
| **17 条旧 v0 死路由**（`/sessions*`, `/roles/*`, `swap-actor`, `rewrite-story`, `/shots/:index`, `keyframes`, `audition`, `render-full`, `/jobs/:jobId/*`）+ `yt-dlp` | **永久删除 / 不挂载** | 对应旧 `service.ts`（1,438 行）与 `face-detect.ts`（151 行），前端 `RemakeView.tsx` 已完全不渲染；云端镜像不装 `yt-dlp`，不调用 `downloadPage()` |

## 其余裁剪路由（云端统一返回 501/410 FEATURE_DISABLED）

| **模块与路由** | **一期处理策略与具体实现** | **归属** |
|-|-|-|
| **3D 导演台（Sculta）**  <br/>4 条路由（L2552–2657） | **一期纳入**：前端摆机位与截帧纯端侧 Three.js WebGL（进出主动销毁渲染上下文防显存泄漏）；服务端 `/3d/sculta/status\|presets` 同步返回，`build\|render` 走 `tv-worker-media` 异步队列执行预装的零显卡纯 CPU `sculta-3d` 二进制（禁止运行时 npx 联网），产出 `.glb` 与视图落 `tv_workspace_blobs` + `tv_project_assets` | **一期纳入**  <br/>（泳道 C） |
| **分支互动剧**  <br/>19 条路由（`interactive/routes.ts`）+ `/publish` | **一期纳入**：编辑/试玩/验证/模拟/导入导出全落 `tv_interactive_stories`，节点生视频与 `video-synth` 复用一期 `tv-worker-gen` + `tv-worker-media`；新增 `/publish` 将静态玩家 HTML 与冻结素材发至**无 Cookie 隔离预览域**（照抄 `open-design` 隔离域防同源 XSS），落库 `tv_interactive_releases` | **一期纳入**  <br/>（泳道 G） |
| **纯本机硬件与桌面独占** | `/local-h3/*` (L2673–2714)、`/api/voice/*` (L3593)、`POST/DELETE /providers*` (L2454–2465)、`/account/login*` & `logout` (L2504–2536)、`/projects/link` (L751)、`/projects/:id/files*` (L2895/2901)、`/diagnostics/export` (L2826–2828)、`/agent-models/*`、`/agents*`、19 条本地 `/agent/sessions*`、10 条本地 `/skills*`、`POST /mcp/check\|setup\|uninstall` 统一返 410/501 `FEATURE_DISABLED` | 永久桌面独占 |

## pilot-tv-kernel 工具集与远程 Streamable HTTP /mcp 复用机制

内置 Pilot 导演与外部远程 /api/opentv/mcp（从独立域阶段即固定此路径，避开统一站点根路径 /mcp 固定转 Motion；od-platform 反代前缀统一 /api/opentv/\*，一期走独立域 + 独立 OIDC 薄封装不绑死统一会话改造）共用同一套薄内核 `pilot-tv-kernel`（12 个受控工具），传输与鉴权壳**直接复用 `open-design@cloud/main` PR #9981–#9988**：

- **12 个核心工具**：只读 4 个（`tv_get_canvas`、`tv_get_node`、`tv_list_assets`、`tv_list_models`，需 `project.read`）；写入/编排 8 个（`tv_batch_build_workflow`、`tv_add_node`、`tv_update_node`、`tv_delete_node`、`tv_connect_nodes`、`tv_run_node`、`tv_run_workflow`、`tv_get_job`/cancel，需 `project.write` + 写围栏 + AMR 计费预检）。
- **`OPEND-7744` 报价确认卡服务端硬拦截**：Pilot 发起任何单节点或整图付费任务前，服务端强制校验 `tv_quote_confirmations`（绑定 `workspace_id + project_id + batch_id + input_fingerprint`，改设定指纹变更则旧卡自动失效）；未确认前底层真实付费调用严格为 0 次；重复确认按 `executed_run_id` 幂等只执行一次；质检并发重拍用行锁原子预占同一批次额度，硬封顶 ≤ 基准费用 20%。
- **无状态传输（#9981）**：`WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined })`，无需 Sticky Session，每次请求按 `McpSubject` 动态装配工具列表（只读 PAT 不暴露写工具）。
- **项目级 PAT 与实时失效（#9982/#9988）**：`POST /api/projects/:id/mcp-tokens` 签发 1 小时有效 PAT，每次 `/mcp` 请求均校验 `tv_mcp_credentials` 未吊销并复核 AMR Workspace 成员身份。
- **写入防冲突围栏（#9983/#9985）**：写操作先抢 `tv_mcp_requests` 项目级单飞锁（并发返 `423 PROJECT_BUSY`，重复 `requestId` 重放结果），事务内校验 `tv_canvases.revision = expectedRevision`（不符返 `409 REVISION_CONFLICT`）。

# 3 类高危边界与异常兜底细节

## ① 视频防重扣、整图 DAG、cancelling 取消态与 Reconciler

| **当前状态** | **触发事件** | **目标状态** | **关键动作与不变量** |
|-|-|-|-|
| (无) | `runNode` / `runWorkflow` | `queued` | 先校验 `tv_quote_confirmations`，写 `tv_video_orders`；撞 `uq_tv_video_orders_active_node` 返回已有 `job_id` / 409，绝不二次下单 |
| `queued` | 上游失败 / 用户取消 | `skipped_upstream_failed` / `cancelled` | 移出 BullMQ 队列，不占 Redis 槽位，零扣费 |
| `queued` | 抢到 Redis 槽，**POST AMR 前** | **`submitting`** | **先事务落库 `submitting` + 租约 + 幂等键 + `request_body_sha256`**，再发 POST；彻底封堵「上游已接单但本地未写回 `remote_task_id` 就崩溃」的盲区 |
| `submitting` | 收到 AMR 202 / 遇 429 | `submitted` / 延迟 `queued` | 收到 202 立刻落库 `remote_task_id`；遇 429 Lua 原子释槽并按 `Retry-After` 延迟重入队；若未落 ID 前崩溃或用户此时取消，均按 `submitting/cancelling` 进补偿查单，**绝不误判零扣费** |
| `submitting` / `submitted` / `polling` | 用户点取消 | `cancelling` | 同步置 `tv_jobs` 与 `tv_video_orders` 为 `cancelling`，发取消请求并保留 `remote_task_id`/`media_fingerprint` |
| `cancelling` | 上游取消成功 / 期间已出片 | `cancelled` / Order:`completed` | 取消成功释槽；若期间上游已出片，**保留已付费视频**落盘 S3 + 标记 `paid_asset_saved=true`，按 `order_seq` 写回画布（旧单晚到只进 `takes` 不切主版本） |

- **跨 Pod 并发槽位**：用 Redis ZSET `tv:video-slots:{workspaceId}` + Lua 原子抢槽/释槽替换原单机 `OpenDesignVideoQueue` 内存 Map，轮询每 2.5s 续租。
- **30s Reconciler**：每 30 秒扫描 `lease_expires_at < NOW()` 的 submitting / submitted / polling / cancelling 订单；已有 remote_task_id 只派发 poll-only 续查，无 ID 则凭 media_fingerprint + 原 Idempotency-Key 查回执；查单遇 409 继续等待，遇 404 先核对归因和回执有效期，绝不据此直接重下。

## ② 多租户全链路防串号

- **清掉所有进程级单例**：彻底移除 `server/providers/opendesign.ts` 的模块级 `cachedStatus` / `desktopAccount` 与 `server/providers/store.ts` 的本地凭证文件读写，全链路显式透传 `RequestAuthContext`。
- **防跨空间 S3 哈希探测**：`tv_workspace_blobs` 主键为 `(workspace_id, sha256)`，S3 Key 强制 `ws/{workspaceId}/blobs/{sha256}`，`/uploads/init` 秒传查重仅查当前空间。
- **AdaptStudio 与物料隔离**：`/api/remake/adapt/lookup`、`/api/remake/library`、`tv_adapt_sources`、`tv_adapt_runs`、SSE 频道 `tv:events:ws:{wsId}:*` 全部绑定 `workspace_id`，跨空间访问一律 403/404。

## ③ tv-worker-media（Karpenter 弹性节点、环境变量配额、中文字体、MP4 防 SSRF）

```bash
OPENTV_UPLOAD_MAX_BYTES=524288000          # 单文件上传上限（默认 500MiB）
OPENTV_UPLOAD_PART_BYTES=10485760          # S3 分片大小（默认 10MiB）
OPENTV_STITCH_MAX_CLIPS=60                 # 单次拼片最大片段数
OPENTV_STITCH_MAX_DURATION_SEC=1800        # 单次拼片最大成片时长（秒）
OPENTV_FFMPEG_THREADS=2                    # FFmpeg 线程数
OPENTV_FFMPEG_FILTER_THREADS=2             # 滤镜线程数
OPENTV_FFMPEG_TIMEOUT_MS=900000            # 单任务 FFmpeg 超时（开发压测期校准）
OPENTV_WORKER_TMP_MAX_BYTES=8589934592     # 临时盘上限（默认 8GiB）
OPENTV_MEDIA_CONCURRENCY=4                 # 单 Media Worker 并发度
OPENTV_MEDIA_LOCK_DURATION_MS=180000       # BullMQ lockDuration
OPENTV_TEMPLATE_CACHE_TTL_SEC=300          # 社区模板清单 Redis 缓存秒数
```

- 独立 opentv Karpenter NodePool 与优雅退出：一期对齐 OpenGame 采用固定副本 + 复制 opengame-nodepool.yml 新建独立 opentv 业务 NodePool（避免与 Game 抢 64 vCPU，不使用 Forgejo Runner 池，不启用 KEDA）；readOnlyRootFilesystem: true + emptyDir (10Gi)、terminationGracePeriodSeconds: 960（保证 >= OPENTV_FFMPEG_TIMEOUT_MS + 60s 不腰斩在途拼片）；收到 `SIGTERM` 先调 `worker.close()` 等在途 FFmpeg 跑完，超时再 SIGKILL 进程组并 `finally` 清空 `/tmp/opentv-*`。
- **中文字体 CI 门禁**：镜像预装 `fonts-noto-cjk`，构建阶段强制执行 `fc-match 'Noto Sans CJK SC'` 与中文硬字幕烧录 `ffprobe` 验证，缺字体直接阻断发版。
- **MP4 直链防 SSRF**：`tv-worker-media` 复用 `server/remake/url-ingest.ts:resolvePublicUrl`，拦截 RFC1918 / Loopback / Link-Local / CGNAT / 非全局 IPv6，DNS-pinned socket 直连，最多 5 跳重定向，流式读取超过 `OPENTV_UPLOAD_MAX_BYTES` 立即中断。
- **社区模板按需落盘**：模板清单走 Redis 5 分钟缓存 + 10s 单飞锁；新建项目时 `tv_project_assets` 先写 `remote_cdn_url`（`blob_sha256 = NULL`）；仅在拼片/探针用到时由 Media Worker 拉取并回填 `blob_sha256`。
- **Sculta 3D 零显卡沙箱预装**：`tv-worker-media` 镜像预装 `sculta-3d` 原生/npm 二进制，禁用运行时 `npx` 联网拉包；单任务跑在独立 `/tmp/sculta-{id}` + 只读根文件系统 + 硬超时，产出 `.glb` 与多视图图落 S3 `tv_workspace_blobs`。

# 前端改造清单（对齐 OPEND-7738 单主壳层融合，严禁毛坯壳）

- **入口锁死不替换**：`web/src/App.tsx`、`packages/opentv/src/App.tsx` 保持不变，直接复用现有完整 UI。
- **统一特性开关 `shared/cloud-features.ts`**：由 `GET /api/runtime-config` 下发。云端 `true`：`CloudAuth`、`MultipartDirectUpload`、`CloudPilot`、`RemoteMcp`、`AdaptStudio`、`DirectMp4Url`、`Sculta3D`、`InteractiveStudio`、`SingleMainShell`；云端 `false`：`YtDlpScrape`、`LocalModelsH3`、`ByokProviders`、`VoiceCompanion`、`LocalCliAgents`、`LocalFolderMount`。

| **改动范围与文件** | **精确改动内容（对齐 `OPEND-7738` & `OPEND-7744`）** |
|-|-|
| **单主壳层融合（重点）**  <br/>`packages/opentv/`  <br/>`web/src/layouts/RootLayout.tsx`  <br/>`web/src/pages/HomePage.tsx` | 去双侧栏套娃：挂入 OD 左栏「TV 工作室」，卸载原独立左栏、顶部多项目栏、画布右侧重复对话栏与独立设置/账单页，清理顶部低价横幅、左下角本地密钥徽章等 4 处主界面伴生残留；承接四模式首页（「一句话拍剧｜短剧拆解改编｜分支互动剧｜空白无限画布」+「200+ 模板库｜我的项目」）；工程内顶栏提供「无限画布｜分镜故事板｜互动剧分支」三视图切换，复用左侧云端唯一主智能体会话流（可一键折叠全屏） |
| `web/src/api/client.ts`  <br/>`web/src/api/transport.ts` | 升级为空间级 uploadBlobDirect(file, projectId?)（仅；音视频/图片标签改为先调 `POST /api/assets/sign` 换短效签名 URL 再赋给 `src`；`assetFileExists` 发 `HEAD` 直接吃后端 200/404（不再触发宿主 `redirect: error`）；高频拖拽节点坐标调 `PATCH .../positions`（不涨 `revision`）；对接报价确认卡确认接口与 `McpToken` |
| `web/src/api/remake.ts`  <br/>`web/src/components/remake/AdaptStudio.tsx` | 保留 `AdaptStudio`，无项目首页直接走空间级 `uploadBlobDirect` 传参考视频；6 个长耗时接口切 202 异步轮询；当 `YtDlpScrape === false` 时仅隐藏外站平台链接入口 |
| `web/src/components/stage3d/`  <br/>`web/src/pages/Interactive*.tsx` | 保留 3D 导演台与分支互动剧入口：进出 3D 台主动调用 `renderer.dispose()` / 销毁 WebGL 上下文释放显存；互动剧新增「发布独立可玩链接」按钮展示无 Cookie 隔离预览域 URL |
| `web/src/api/sse.ts`  <br/>`web/src/store/workflowActions.ts` | SSE 断线重连触发 `refreshJobs()` + `reloadCanvas()`；适配 `submitting` / `cancelling` 禁用重复点击；旧单晚到只追加 `takes` 不切主预览；409 冲突走 `reconcileCanvas.ts` |
| `web/src/pages/McpPage.tsx`  <br/>`web/src/pages/SettingsPage.tsx` | 展示远程 Streamable HTTP `/mcp` 与项目 PAT 管理（`open-design#9988`）；隐藏本地 H3、BYOK、语音伴侣、本地 CLI Agent 与本地目录挂载 |

# 24h 多 Agent 并行开发分片方案（PR-0 + 7 条零冲突泳道 + Plane 留痕）

## PR-0 底座门禁（T+0–2h，单人合入 cloud/main 后再放 7 条泳道并行）

- **写入范围**：`server/db/migrations/0001–0007`（全套 16 张表锁死迁移号）、`server/cloud/db/*`、`server/cloud/auth/*`（复用 `open-design` OIDC/AMR/Lens + **先做 Lite 模型实测对照**）、`server/cloud/storage/*`、`shared/cloud-contracts.ts`、`shared/cloud-features.ts`、路由骨架、`deploy/docker-compose.test.yml`（真 PG 16 + MinIO + Redis）。
- **出闸门禁**：空白 PG 16 幂等跑通 0001–0007（16 张表）两次无报错；同时完成 core/amr 新增 OPENTV_PILOT_SERVICE_TOKEN 小 PR 与 infra/apps 双镜像 Chart/独立 opentv NodePool/PILOT_OUTBOUND_HOSTS 基建准备；缺/错 `x-od-workspace-id` 鉴权中间件返 403；MinIO 分片 Presigned PUT/GET 回环字节一致。

## 7 条零冲突并行泳道（T+2–14h，严格目录白名单 + 真环境验收用例）

| **泳道** | **负责模块** | **独占目录写入白名单** | **必须跑绿的真环境验收用例（含全部评审项）** |
|-|-|-|-|
| **泳道 A** | 项目/画布（坐标免涨版本）/空间级直传/签名/`HEAD` 直返/模板/物料 | `server/cloud/routes/{projects,canvases,assets,templates,materials,uploads}/**`  <br/>`server/cloud/services/{project,blob}-store.ts`  <br/>`server/cloud/tests/lane-a/**` | 1. 真 PG：连续拖拽调 `PATCH .../positions` 不涨 `revision`；旧结构版本返 409  <br/>2. 空间级无 `projectId` 分片上传 MinIO → 绑定项目 → 过期未引用 GC 清理  <br/>3. 宿主内 `POST /api/assets/sign` 预览/Range 拖动、`HEAD` 直返 200/404 不返 302、跨空间 403 全绿  <br/>4. 模板 `blob_sha256=NULL` + `remote_cdn_url` 过 CHECK |
| **泳道 B** | BullMQ + Redis SSE + AMR 客户端 + tv-worker-gen（内置 30s 巡检）（`submitting` & 乱序保护） | `server/cloud/routes/{jobs,events}/**`  <br/>`server/cloud/services/{job-queue,amr-client,event-bus}.ts`  <br/>`server/cloud/workers/{gen,reconciler}/**`  <br/>`server/cloud/tests/lane-b/**` | 1. **Lite 模型实测**：同一用户+空间验证 HappyWan Lite / Nano Banana 3 Lite 列表、报价、下单、扣费归属  <br/>2. **强杀 `submitting` 窗口**：POST AMR 后落 ID 前强杀 Worker，验证只下一单、取消不误判零扣费、Reconciler 凭 `fingerprint` 找回成片（409 续等 / 404 不直接重下）  <br/>3. **并发与乱序**：10 镜头同时完成 + 连续拖拽零 409；旧单晚到只进 `takes` 不切主版本  <br/>4. 抓包断言无 `Authorization` 头、302 剥离内部头、踢人即 403 停扣 |
| **泳道 C** | `tv-worker-media`（Karpenter + FFmpeg + 中文字体 + **Sculta 3D 白模** + 模板落盘 + MP4 防 SSRF） | `server/cloud/workers/media/**`  <br/>`server/cloud/media/**`  <br/>`server/cloud/routes/sculta/**`  <br/>`deploy/Dockerfile.services（target: worker-media）`  <br/>`server/cloud/tests/lane-c/**` | 1. 真 FFmpeg 烧录 UTF-8 中文硬字幕（思源黑体无方块）落 MinIO 通过 `ffprobe`  <br/>2. 容器内离网执行预装 `sculta-3d` 生成 `.glb` 与多视图图落 S3  <br/>3. 防 SSRF 拦内网 IP；合法 MP4 直链下载抽帧  <br/>4. 模板按需落盘回填 `blob_sha256`；`/tmp/opentv-*` 零残留 |
| **泳道 D** | 短剧改编 `AdaptStudio` 后端（19 活跃路由 + 6 异步 Job + 删 17 旧 v0） | `server/cloud/routes/remake/**`  <br/>`server/cloud/services/adapt-store.ts`  <br/>`server/cloud/workers/adapt/**`  <br/>`server/cloud/tests/lane-d/**` | 1. **零项目全新空间 E2E**：无任何项目的新空间走完空间级上传 → 拆解 → 建画布全流程  <br/>2. 19 活跃路由可用、17 旧 v0 路由 404/410、外站链接返 `422 EXTERNAL_SITE_UNSUPPORTED`  <br/>3. 空间 B 查 `/adapt/lookup` 与 `/library` 严格隔离看不到空间 A |
| **泳道 E** | `pilot-tv-kernel` + **`OPEND-7744` 报价卡服务端硬校验** + 远程 Streamable HTTP `/mcp` | `server/cloud/pilot/**`  <br/>`server/cloud/mcp/**`  <br/>`server/cloud/services/quote-gate.ts`  <br/>`server/cloud/tests/lane-e/**` | 1. **报价卡硬拦截**：未确认 0 次付费调用、改设定旧卡失效、重复确认只跑一次、并发重拍原子预占合计 ≤ 基准费用 20%  <br/>2. 无状态 `/mcp` 连通、只读 PAT 藏写工具、吊销/踢人秒级 401/403  <br/>3. 并发写返 `423 PROJECT_BUSY`、重复 `requestId` 重放、旧版本返 409 |
| **泳道 F** | 前端单主壳层融合（去双侧栏/四模式首页/三视图）+ 直传/签名/坐标/3D WebGL 销毁/Adapt/MCP | `web/src/**`  <br/>`packages/opentv/**`  <br/>`web/tests/**` | 1. 宿主内无双侧栏、无双聊天框、无 4 处桌面残留；四模式首页与三视图切换正常  <br/>2. 进出 3D 台验证 WebGL 上下文销毁释放显存  <br/>3. 媒体先签 URL 加载、`HEAD` 导出预检通过、坐标拖拽不涨版本、6 个 Adapt 接口异步轮询全绿 |
| **泳道 G** | 分支互动剧后端（19 路由 + `tv_interactive_stories`）+ 无 Cookie 隔离预览域独立链接发布 | `server/cloud/routes/interactive/**`  <br/>`server/cloud/services/interactive-store.ts`  <br/>`server/cloud/tests/lane-g/**` | 1. 互动剧 CRUD、分支校验、试玩模拟、画布互导与视频合成复用一期 Worker 跑通  <br/>2. 发布独立可玩链接后，无 Cookie 隔离预览域可免登录试玩且与主站域隔离防 XSS；暂停/撤回立即失效  <br/>3. 跨空间 403 越权全绿 |

## 合拢与 Fixed Test 自动 E2E（T+12–48h）

6 条泳道合入 `cloud/main` 后，在 `deploy/docker-compose.test.yml` 跑通本地全套集成回归，随后自动部署 Fixed Test 环境，由 E2E Agent 无人值守跑完真 OIDC、真 S3 CORS、真模型 429、真 FFmpeg 中文硬字幕拼片、AdaptStudio 改编建画布与远程 `/mcp` 连通性验证，全绿即交付 QA 提测。

> **Plane 关联与多 Agent 排错留痕硬规矩（母单 OPEND-7738）**
> - **统一挂母单**：PR-0 与泳道 A–G 在 Plane 母单 `OPEND-7738` 下各建对应子单。
> - **PR 强绑定**：每条 PR 标题强制带子单号 `[OPEND-xxxx]`，开 PR 后 Agent 立即调用 `plane api link create` 将 PR 链接挂到对应子单。
> - **问题可追溯**：任何环境踩坑、模型报错、重跑根因与验收截图/日志路径，均由 Agent 通过 `plane api comment create` 写回对应子单，确保事后从 `OPEND-7738` 子单树一键复盘全链路。
