# Game 0.1.0-alpha.2 verification

This branch alone fails registration and both size targets for a cold mount. It excludes the separate media, locale, isolated preview and style changes. The [build and measurement instructions](opendesign-game-product.md#pack-and-audit-the-platform-product) reproduce these checks locally.

| Measurement | Gzip bytes | Limit | Result |
| --- | ---: | ---: | --- |
| Static entry graph | 138,909 | 196,608 | Within the temporary allowance |
| Cold Game mount | 8,480,257 | 196,608 | Over budget |
| Entire distribution | 12,895,119 | 2,000,000 | Over budget |

Three independent Chromium launches returned the same cold total. Each used the unpacked release, a fake platform bridge, shared peers and local HTTP gzip level 9. The probe counted Game response bodies requested through the first visible composer and two animation frames. It included the workspace dynamic import, its CSS and the community briefs. It excluded shell peers, HTTP headers, external services and backend data. This measures the product locally. Repeat on the signed composition before acceptance.

## Unpacked CLI results

The published `@opendesignai/dev-runtime@0.1.0-alpha.2` accepts `od_origin=opengame` alongside `sourceProduct=opengame`. **Both commands still exit 1.** The release pins both shared packages at `0.1.0-alpha.3`. The checker and the platform require `@opendesignai/contracts` and `@opendesignai/shell-sdk` at `0.1.0-alpha.4`. Two stylesheets also fail product scoping, and the distribution exceeds its hard cap by 10,895,119 bytes. No source boundary or identity conflict was reported.

The run used Node 26.11.1 and [od-platform at `293119b48`](https://github.com/nexu-io/od-platform/tree/293119b4847426f60ca6b7a7a11c21d3b8b9f76b). The archive matches the SHA-512 integrity measured at `0d44fbca8`. The checker update changes development dependencies only. From the extracted `package/` directory with the installed Game peers available in its parent, run the following commands using the Game installation's `od-app` binary.

~~~sh
od-app check --manifest open-design.json --tier L2
od-app register --manifest open-design.json --platform "$OD_PLATFORM" --check
~~~

The archive contains 495 files under `src/`, including the original Super Agent workspace. The package-level `sources.json` stays local. The distribution limit applies to `dist/` excluding source maps. The checker reads the 196,608-byte allowance from `product.json`. In separate copies we changed one field at a time to verify schema, route coverage and the 102,400-byte limit. The control results list only the additional diagnostics.

Neither command reached the mount worker or printed JSON to stdout. The report below preserves both exit codes and both output streams verbatim. The [combined run and independent route diagnostics](opendesign-game-cold-start.md) separate the package failures from lifecycle findings.

```json
{
  "package": "@opendesignai/game@0.1.0-alpha.2",
  "archiveBytes": 17440552,
  "sourceCount": 495,
  "integrity": "sha512-Ydxa4LXq1P3GBTjieN81A8/7xfpvY8INhn0VOGBozN6D2ebIgYXrZlRMU+aG/ErYETxmel45MHKL91xgdZRhfw==",
  "devRuntime": "0.1.0-alpha.2",
  "platform": "293119b4847426f60ca6b7a7a11c21d3b8b9f76b",
  "contracts": "0.1.0-alpha.3",
  "shellSdk": "0.1.0-alpha.3",
  "check": {
    "status": 1,
    "stdout": "",
    "stderr": "od-app: shared package range mismatch: @opendesignai/contracts\nshared package range mismatch: @opendesignai/shell-sdk\nCSS must be anchored to its own product root in ArtifactBrowserPane.css\nCSS must be anchored to its own product root in GameWorkspace.css\ndist budget: 12895119 gzip bytes exceeds 2000000\ngame: first load 138909, dist 12895119 gzip bytes\n"
  },
  "register": {
    "status": 1,
    "stdout": "",
    "stderr": "od-app: shared package range mismatch: @opendesignai/contracts\nshared package range mismatch: @opendesignai/shell-sdk\nCSS must be anchored to its own product root in ArtifactBrowserPane.css\nCSS must be anchored to its own product root in GameWorkspace.css\ndist budget: 12895119 gzip bytes exceeds 2000000\ngame: first load 138909, dist 12895119 gzip bytes\n"
  },
  "diagnostics": {
    "smokeRoutes": [
      "/studios/game",
      "/studios/game/explore",
      "/studios/game/editor/catch-goose-3d",
      "/studios/game/play/catch-goose-3d"
    ],
    "negativeControls": [
      {
        "name": "invalid delivery",
        "status": 1,
        "extraDiagnostics": [
          "product schema: /delivery: must be equal to one of the allowed values",
          "artifact budget: 138909 gzip bytes exceeds 102400"
        ]
      },
      {
        "name": "foreign smoke route",
        "status": 1,
        "extraDiagnostics": [
          "routes must be unique literal paths inside the product base path",
          "artifact budget: 138909 gzip bytes exceeds 102400"
        ]
      },
      {
        "name": "missing navigation path",
        "status": 1,
        "extraDiagnostics": [
          "smoke.routes must cover every manifest navigation path"
        ]
      },
      {
        "name": "zero budget",
        "status": 1,
        "extraDiagnostics": [
          "product schema: /smoke/firstLoadBudget/gzip: must be >= 1",
          "artifact budget: 138909 gzip bytes exceeds 102400"
        ]
      },
      {
        "name": "standard budget",
        "status": 1,
        "extraDiagnostics": [
          "artifact budget: 138909 gzip bytes exceeds 102400"
        ]
      }
    ]
  },
  "coldGzipBytesByRun": [
    8480257,
    8480257,
    8480257
  ],
  "cold": {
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
        "path": "/dist/binding-DvMMK2c6.js",
        "gzipBytes": 289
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
        "path": "/dist/meta.svg",
        "gzipBytes": 989
      },
      {
        "path": "/dist/douyin.svg",
        "gzipBytes": 901
      },
      {
        "path": "/dist/google-ads.svg",
        "gzipBytes": 346
      }
    ],
    "coldGzipBytes": 8480257
  }
}
```
