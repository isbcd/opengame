# Game 0.1.0-alpha.2 verification

This branch alone fails registration and both size targets for a cold mount. It excludes the separate media, locale, isolated preview and style changes. The [build and measurement instructions](opendesign-game-product.md#pack-and-audit-the-platform-product) reproduce these checks locally.

| Measurement | Gzip bytes | Limit | Result |
| --- | ---: | ---: | --- |
| Static entry graph | 138,909 | 196,608 | Within the temporary allowance |
| Cold Game mount | 8,480,257 | 196,608 | Over budget |
| Entire distribution | 12,895,119 | 2,000,000 | Over budget |

Three independent Chromium launches returned the same cold total. Each used the unpacked release, a fake platform bridge, shared peers and local HTTP gzip level 9. The probe counted Game response bodies requested through the first visible composer and two animation frames. It included the workspace dynamic import, its CSS and the community briefs. It excluded shell peers, HTTP headers, external services and backend data. This measures the product locally. Repeat on the signed composition before acceptance.

## Unpacked CLI results

Node 26.11.1 ran both commands below in the unmodified extracted package. The installed CLI was `@opendesignai/dev-runtime@0.1.0-alpha.1`. A second run used the platform CLI source at `cf3a316d24fdb367b0d5d92a2d9174512107ea0b` with the installed shell metadata. Both runs used that platform checkout for registration.

~~~sh
od-app check --manifest open-design.json --tier L2
od-app register --manifest open-design.json --platform "$OD_PLATFORM" --check
~~~

The archive contains 495 files under `src/`, including the original Super Agent workspace. The package-level `sources.json` stays local. The extracted source tree passed the platform boundary scan. Neither CLI reported a missing source directory. The distribution limit applies to `dist/` excluding source maps.

Both commands exited before producing JSON on stdout. The report records the complete status, stdout and stderr for both runs. The installed checker stops at CSS scope. The platform source run identifies two stylesheets and the distribution size failure. Both registration checks reject the shared `opengame` alias.

The separate platform schema and manifest checks rejected each negative control listed below. The tighter budget control used the same artifact with a 102,400-byte cap. The CLI did not reach its route tests. Running the platform mount worker separately exposed `mount failed: Unsupported Game resource` on all four routes. Game tries to read community briefs before returning its handle. The worker imports the entry from a file URL, which the Game resource client rejects. Serving the modules and JSON over local HTTP allowed all four mounts to return an unmount function. Repeat the full lifecycle checks after integrating on-demand community data.

```json
{
  "package": "@opendesignai/game@0.1.0-alpha.2",
  "archiveBytes": 17440552,
  "sourceCount": 495,
  "installed": {
    "integrity": "sha512-Ydxa4LXq1P3GBTjieN81A8/7xfpvY8INhn0VOGBozN6D2ebIgYXrZlRMU+aG/ErYETxmel45MHKL91xgdZRhfw==",
    "check": {
      "status": 1,
      "stdout": "",
      "stderr": "od-app: CSS must be anchored to its own product root\n"
    },
    "register": {
      "status": 1,
      "stdout": "",
      "stderr": "od-app: identity conflict: opengame\n"
    }
  },
  "platformSource": {
    "integrity": "sha512-Ydxa4LXq1P3GBTjieN81A8/7xfpvY8INhn0VOGBozN6D2ebIgYXrZlRMU+aG/ErYETxmel45MHKL91xgdZRhfw==",
    "check": {
      "status": 1,
      "stdout": "",
      "stderr": "od-app: CSS must be anchored to its own product root in ArtifactBrowserPane.css\nCSS must be anchored to its own product root in GameWorkspace.css\ndist budget: 12895119 gzip bytes exceeds 2000000\ngame: first load 138909, dist 12895119 gzip bytes\n"
    },
    "register": {
      "status": 1,
      "stdout": "",
      "stderr": "od-app: identity conflict: opengame\nCSS must be anchored to its own product root in ArtifactBrowserPane.css\nCSS must be anchored to its own product root in GameWorkspace.css\ndist budget: 12895119 gzip bytes exceeds 2000000\ngame: first load 138909, dist 12895119 gzip bytes\n"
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
    "extractedAuditSource": "pass",
    "static": {
      "gzipBytes": 138909,
      "budget": 196608,
      "totalGzipBytes": 12895119,
      "totalBudget": 2000000,
      "scope": "entry, preloads, static imports and CSS",
      "fileCount": 178,
      "errors": [
        "CSS must be anchored to its own product root in ArtifactBrowserPane.css",
        "CSS must be anchored to its own product root in GameWorkspace.css",
        "dist budget: 12895119 gzip bytes exceeds 2000000"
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
        "gzipBytes": 6586
      },
      {
        "path": "/dist/i18n-Dvlk-XqO.js",
        "gzipBytes": 82941
      },
      {
        "path": "/dist/context-CSvE9oaP.js",
        "gzipBytes": 204
      },
      {
        "path": "/dist/signIn-DNGgqNqo.js",
        "gzipBytes": 1034
      },
      {
        "path": "/dist/binding-DvMMK2c6.js",
        "gzipBytes": 289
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
        "path": "/dist/routes-DxJWbtni.js",
        "gzipBytes": 1346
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
        "path": "/dist/GameWorkspace-8aemeYpD.js",
        "gzipBytes": 8154134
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
    "coldGzipBytes": 8480257
  }
}
```
