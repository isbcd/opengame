# 本地一键带平台壳启动（OpenTV Cloud + od-platform Shell）

用于在 `cloud/main` 上**一条命令**把 OpenTV 云端后端与 `od-platform` 宿主壳一起拉起来，本机带壳看 UI、改前端组件实时热更新，无需连 AMR Test、无需真实账号、也不需要额外检出 `od-platform` 仓库。

## 前置依赖

- Node.js >= 24
- Docker（本地会拉起临时 `postgres:16-alpine`、`redis:7-alpine`、`quay.io/minio/minio:latest` 容器，退出时自动销毁）

## 启动命令

```bash
npm run dev:platform
```

看到 `Ready: http://127.0.0.1:18747/opentv` 后直接在浏览器打开即可。

可选参数：
- `--port <port>`：自定义前端 Vite 端口（默认 `18747`）
- `--no-docker`：复用已有的 `DATABASE_URL`（必须指向 `/opentv` 库）、`REDIS_URL` 与 `S3_ENDPOINT`
- `--no-seed`：跳过初始化示例项目

## 做了什么 & 安全边界

1. **单进程平台壳 + 热更新**：通过 `packages/opentv` 内已安装的 `@opendesignai/dev-runtime`（`odDevShell`）在一个 Vite 8 进程里同时起 `od-platform` 壳并挂载 `packages/opentv/src/App.tsx`，自动复用 `packages/opentv/postcss.config.mjs` 的 CSS 作用域隔离；改 `web/src/**` 实时热更新，改 `packages/opentv/src/App.tsx` 自动整壳重载。
2. **真后端 + 真 PG/Redis/MinIO**：自动跑通 `0001`–`0008` 迁移，启动真实 `tv-api`（完整 `requireWorkspace` 鉴权、S3 直传 CORS、项目/画布/素材/AdaptStudio/互动剧路由），并通过网关自动写入示例项目。
3. **仅回环隔离**：仅监听 `127.0.0.1`，拒绝跨源请求；浏览器仅持有本地回环 Cookie（`opentv_dev_session`），由本地代理翻译为 `__Host-opentv`，不会转发开发者其他 Cookie，也不连接 AMR Test 或外发遥测。
4. **退出自动清理**：按 `Ctrl+C` 自动停止服务并销毁临时容器。

> 说明：本机启动使用进程内合成 AMR/OIDC stub，适合验 UI、壳层融合、画布/上传/业务接口；真登录回调、真实计费与 Pilot 跨系统联调仍需在 Fixed Test 环境验收。
