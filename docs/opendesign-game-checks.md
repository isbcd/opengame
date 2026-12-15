# Game 0.1.0-alpha.1 verification

This branch alone fails registration and both size targets for a cold mount. It excludes the separate media, locale, isolated preview and style changes. The [build and measurement instructions](opendesign-game-product.md#pack-and-audit-the-platform-product) reproduce these checks locally.

| Measurement | Gzip bytes | Limit | Result |
| --- | ---: | ---: | --- |
| Static entry graph | 138,909 | 196,608 | Within the temporary allowance |
| Cold Game mount | 8,480,258 | 196,608 | Over budget |
| Entire distribution | 12,895,131 | 2,000,000 | Over budget |

Three independent Chromium launches returned the same cold total. Each used the unpacked release, a fake platform bridge, shared peers and local HTTP gzip level 9. The probe counted Game response bodies requested through the first visible composer and two animation frames. It included the workspace dynamic import, its CSS and the community briefs. It excluded shell peers, HTTP headers, external services and backend data. This measures the product locally. Repeat on the signed composition before acceptance.

## Unpacked CLI results

Node 26.11.1 ran both commands below in the unmodified extracted package. The installed CLI was `@opendesignai/dev-runtime@0.1.0-alpha.1`. A second run used the platform CLI source at `cf3a316d24fdb367b0d5d92a2d9174512107ea0b` with the installed shell metadata. Both runs used that platform checkout for registration.

~~~sh
od-app check --manifest open-design.json --tier L2
od-app register --manifest open-design.json --platform "$OD_PLATFORM" --check
~~~

The commands exited before producing JSON on stdout. The report below records the complete status, stdout and stderr for both runs, replacing the temporary directory with `<unpack>`. The installed checker requires a source directory in the archive. Registration rejects the platform-requested reuse of `opengame` for `od_origin`. The source CLI also reports the two unscoped selector groups and distribution size failure.

The platform schema and manifest checks ran separately against the extracted files. They rejected each negative control listed below. The local source audit passed against the full staging tree. The tighter budget control used the same artifact and the 102,400-byte cap. The CLI did not reach its route tests. Running the platform mount worker separately on each of the four paths failed `mount.handle` on all four. Schema validation alone does not establish route readiness.

```json
{
  "package": "@opendesignai/game@0.1.0-alpha.1",
  "archiveBytes": 12869823,
  "installed": {
    "integrity": "sha512-7tPdt+s5QtdumMCSMwB079tITxli7qDfvmdH4fkeiJWv7AZjhrXQ8lPy/yVpN7zkVTgxP6ctdyTf6vifDjeL8A==",
    "check": {
      "status": 1,
      "stdout": "",
      "stderr": "od-app: ENOENT: no such file or directory, scandir '<unpack>/package/src'\n"
    },
    "register": {
      "status": 1,
      "stdout": "",
      "stderr": "od-app: identity conflict: opengame\n"
    }
  },
  "platformSource": {
    "check": {
      "status": 1,
      "stdout": "",
      "stderr": "od-app: ENOENT: no such file or directory, lstat '<unpack>/package/src'\nCSS must be anchored to its own product root in ArtifactBrowserPane.css\nCSS must be anchored to its own product root in GameWorkspace.css\ndist budget: 12895131 gzip bytes exceeds 2000000\ngame: first load 138909, dist 12895131 gzip bytes\n"
    },
    "register": {
      "status": 1,
      "stdout": "",
      "stderr": "od-app: identity conflict: opengame\nCSS must be anchored to its own product root in ArtifactBrowserPane.css\nCSS must be anchored to its own product root in GameWorkspace.css\ndist budget: 12895131 gzip bytes exceeds 2000000\ngame: first load 138909, dist 12895131 gzip bytes\n"
    }
  },
  "diagnostics": {
    "schema": "pass",
    "matchRegistration": "pass",
    "smokeRoutes": [
      "/studios/game",
      "/studios/game/explore",
      "/studios/game/editor/catch-goose-3d",
      "/studios/game/play/catch-goose-3d"
    ],
    "negativeControls": [
      "invalid delivery",
      "foreign smoke route",
      "missing navigation path",
      "zero budget"
    ],
    "localAuditSource": "pass",
    "static": {
      "gzipBytes": 138909,
      "budget": 196608,
      "totalGzipBytes": 12895131,
      "totalBudget": 2000000,
      "scope": "entry, preloads, static imports and CSS",
      "fileCount": 178,
      "errors": [
        "CSS must be anchored to its own product root in ArtifactBrowserPane.css",
        "CSS must be anchored to its own product root in GameWorkspace.css",
        "dist budget: 12895131 gzip bytes exceeds 2000000"
      ]
    },
    "tightenedLimit": "artifact budget: 138909 gzip bytes exceeds 102400"
  },
  "coldMount": {
    "chromium": "159.0.8154.6",
    "route": "/studios/game",
    "requests": [
      {
        "path": "/dist/App.js",
        "gzipBytes": 6587
      },
      {
        "path": "/dist/i18n-D0f5sFOb.js",
        "gzipBytes": 82940
      },
      {
        "path": "/dist/binding-DvMMK2c6.js",
        "gzipBytes": 289
      },
      {
        "path": "/dist/signIn-DNGgqNqo.js",
        "gzipBytes": 1034
      },
      {
        "path": "/dist/context-CSvE9oaP.js",
        "gzipBytes": 204
      },
      {
        "path": "/dist/routes-DxJWbtni.js",
        "gzipBytes": 1346
      },
      {
        "path": "/dist/account-plan-ToVdaRlm.js",
        "gzipBytes": 170
      },
      {
        "path": "/dist/briefs-UAc_p3eV.js",
        "gzipBytes": 3793
      },
      {
        "path": "/dist/App.css",
        "gzipBytes": 42546
      },
      {
        "path": "/dist/community-game-briefs.json",
        "gzipBytes": 20547
      },
      {
        "path": "/dist/GameWorkspace-DqUZY5iM.js",
        "gzipBytes": 8154135
      },
      {
        "path": "/dist/GameWorkspace.css",
        "gzipBytes": 163852
      },
      {
        "path": "/dist/telegram.svg",
        "gzipBytes": 579
      },
      {
        "path": "/dist/google-ads.svg",
        "gzipBytes": 346
      },
      {
        "path": "/dist/meta.svg",
        "gzipBytes": 989
      },
      {
        "path": "/dist/douyin.svg",
        "gzipBytes": 901
      }
    ],
    "coldGzipBytes": 8480258
  }
}
```
