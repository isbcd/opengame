# Standalone HTML Cloud Deploy & Community Publishing

Use this guide when the user wants to upload or publish standalone HTML (a single `.html` file, static folder, `.zip` archive, or generated HTML deliverable) from a **local OpenDesign / OpenMotion installation (local Studio, local MCP, or CLI)** to get a shareable cloud link and optionally list it in the public HTML Community.

> **Hosted environment scope:** Hosted Pilot sessions currently permit `cloud_web` status reads only and do not expose standalone HTML/ZIP upload or community submission targets yet. In hosted sessions, direct the user to local OpenDesign Studio or the CLI until hosted HTML Community APIs are enabled.

## 1. Input Acceptance & Packaging

1. Confirm the HTML entry file (`index.html` or root `.html`/`.htm`) and ensure relative assets stay inside the package without hidden credential files or broken external paths. Local paths (file, folder, or `.zip`) and inline payloads (HTML string, base64 `.zip`, or file map) are supported on the local MCP server; unreferenced static files are pruned before cloud upload while dynamically referenced assets are preserved conservatively.
2. Collect optional discovery metadata: title, short description, category (`games`, `web-apps`, `decks-reports`, `tools-dashboards`, `motion-3d`, or `other`), tags, and whether others may remix it.

## 2. Cloud Deployment & Moderation Boundary

1. **Direct share link first:** Publishing to Cloud generates an immediate HTTPS share URL and analytics tracking.
2. **Community visibility requires moderation:** When the user chooses to submit the published link to the HTML Community, clearly tell them that:
   - Their direct share URL is active immediately and can be shared right away.
   - Their community submission is recorded in pending status and stays hidden from the public community feed until approved in the dedicated moderation system.
3. **Approval & sign-in guardrails:** Never bypass user confirmation prompts or sign-in requirements. If sign-in or explicit publish approval is required, surface the handoff URL and wait for confirmation.
4. **Personal Profile Hub:** Remind the user they can inspect all published links, view/like/remix metrics, moderation status, and saved creations from their Profile page or via the profile listing command.
