# Cloud foundation

Cloud processes are separate from the local server, desktop sidecar and stdio MCP.
The API image serves HTTP on 4173 and provides the migration and generation commands.
Run the migration job before rolling out the three services.

| Process | Image target | Entrypoint |
| --- | --- | --- |
| Migration job | api | `node dist/server/db/migrate.js` |
| API | api | `node dist/server/cloud/index.js` |
| tv-worker-gen | api | `node dist/server/cloud/workers/gen/index.js` |
| tv-worker-media | worker-media | `node dist/server/cloud/workers/media/index.js` |

Use a dedicated `DATABASE_URL` ending in `/opentv`. Migration receipts live in
`migration_history`. The seven reserved migrations create 17 named public tables
(3 + 4 + 2 + 1 + 3 + 2 + 2). Never renumber a released migration.
Both workers use `REDIS_URL` and optional `REDIS_PASSWORD`. The generation worker
also inspects pending orders every 30 seconds. A missing receipt keeps the order
active. Retain the exact submitted bytes for fingerprinting and never enqueue
user authorization headers. Internal calls use `AMR_API_INTERNAL_URL` and
`AMR_INTERNAL_TOKEN`. AMR controls paid model availability and grant eligibility.

Set `APP_PUBLIC_ORIGIN`, `INTERACTIVE_PREVIEW_PUBLIC_ORIGIN`, `SESSION_SECRET`
(at least 32 characters), `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`,
`OIDC_CALLBACK_URL` and optionally `OIDC_SCOPES` on the API.
Use a dedicated `OPENTV_PILOT_SERVICE_TOKEN` for Pilot. Pass `S3_REGION`, `S3_BUCKET`
and workload identity to API and media. `S3_PRESIGN_GET_TTL_SEC` defaults to 900.
Set `METRICS_PORT` to serve Lens/Prometheus metrics on the internal listener.
Mount a writable /tmp for media tools.

Forward the original Host header. Only expose /r/{releaseId} on the separate
HTTPS preview host. Keep cookies host-only and strip credentials at the preview
proxy. The API host serves /auth/login?workspaceId=..., the configured OIDC callback,
and /api/opentv/*. Reserve /api/health/live and /api/health/ready for probes.
Pass x-od-workspace-id on authenticated requests, including /api/opentv/mcp.

## Parallel route ownership

Each lane owns its subdirectory under server/cloud/routes and its matching
/api/opentv path segment. Extend the lane router in place. Keep the top-level
registry, shared guards and reserved migrations unchanged for lane-local work.

| Directory and prefix | Scope |
| --- | --- |
| projects | Projects and canvases |
| assets | Project assets and multipart uploads |
| generation | DAGs, jobs, quotes and orders |
| materials | Workspace library |
| adapt | Adaptation sources and runs |
| interactive | Stories and publication |
| mcp | Streamable HTTP and credential-bound tools |

## Local gates

Use a fresh, disposable Compose project. The integration test targets only the
loopback ports below the Compose file and uses synthetic AMR responses. Run
`down -v` only for this test project to discard fixtures.

```sh
npm ci --include=optional
node --experimental-strip-types --test tests/cloud*.test.ts
docker compose -p opentv-gate -f deploy/docker-compose.test.yml up -d --wait
node --experimental-strip-types --test tests/cloud.integration.ts
docker compose -p opentv-gate -f deploy/docker-compose.test.yml down -v
docker build --target api -t opentv-api -f deploy/Dockerfile.services .
docker build --target worker-media -t opentv-media -f deploy/Dockerfile.services .
docker run --rm --network none --read-only --tmpfs /tmp opentv-media sh -ec \
  'fc-match "Noto Sans CJK SC"; sculta --version; ffmpeg -version'
```
