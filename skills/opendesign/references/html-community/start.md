# OpenDesign Explore — HTML Cloud Deploy & Community Workflow

Deploy any standalone HTML file, multi-file static directory, or ZIP bundle to OpenDesign Cloud to get an instant sandboxed HTTPS link (`/share/html/<slug>`), and optionally publish it to **OpenDesign Explore** (`/html-explore`).

## 1. One-Click Cloud Deploy (Instant Share Link)

Use `opendesign_publish` with `target="cloud_web"` and `action="publish"`:

```json
{
  "tool": "opendesign_publish",
  "arguments": {
    "target": "cloud_web",
    "action": "publish",
    "params": {
      "targetKind": "html",
      "title": "My Interactive Demo",
      "htmlContent": "<!doctype html><html>...</html>",
      "publishToCommunity": false,
      "showShareShell": false
    }
  }
}
```

- **Payload options**: pass `params.htmlContent` (UTF-8 HTML string), `params.files` (`[{ path, text | contentBase64 }]`), or `params.zipBase64` (base64 ZIP archive).
- **Automatic dependency tree-shaking & safety preflight**: unreferenced bundle files are pruned automatically, and every upload is scanned for phishing forms, leaked credentials, miners, and malicious scripts before hosting.
- **Share Shell toggle (`params.showShareShell`)**: defaults to `false` for clean full-screen display; set `true` to wrap the live share URL with a lightweight colleague review bar linking to `/html-explore/<slug>` pin comments.
- **Community publishing**: set `publishToCommunity: true` (or `visibility: "public"`) along with `category` (`"games" | "web-apps" | "decks-reports" | "tools-dashboards" | "motion-3d" | "other"`), `description`, `tags`, and `allowRemix`.

## 2. Manage Personal Published Links & Submissions

Use `opendesign_publish` with `target="html_community"`:
- `action="list"` — inspect profile metrics and all published HTML links.
- `action="status"` with `params.submissionId` — check live moderation status.
- `action="submit"` — submit an existing trusted OpenDesign share link to OpenDesign Explore.
- `action="withdraw"` with `params.submissionId` — unlist a creation from the public community feed.

## 3. Discover OpenDesign Explore Creations

Use `opendesign_catalog` with `kind="html_community"`:
- `action="search"` (or `"list"`) with optional `category`, `query`, `limit`, `cursor`.
- `action="get"` with `id` to inspect item details, comments, and related works.
