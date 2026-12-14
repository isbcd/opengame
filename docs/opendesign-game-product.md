# OpenGame in the OpenDesign shell

The package name `@opendesignai/game` follows the host's product package convention. The manifest uses the short name `game`. The only platform mount point for Game is `/studios/game`. The router reads its basename from `ctx.basePath`. The package uses its own npm lockfile for the OpenDesign dev runtime and Vite 8, so the standalone Studio build can continue using Vite 6. [Manifest](../packages/game/open-design.json) · [Package](../packages/game/package.json)

| File | Responsibility |
| --- | --- |
| [`open-design.json`](../packages/game/open-design.json) | Declares the `./App` mount and the `session@1` capability. |
| [`src/App.tsx`](../packages/game/src/App.tsx) | Connects the shell bridge, mounts the router and React root, and releases them on unmount or failed setup. |
| [`src/GameHome.tsx`](../packages/game/src/GameHome.tsx) | Displays the product name and follows the shell account state. |
| [`vite.config.ts`](../packages/game/vite.config.ts) | Builds the ESM library with stylesheet imports, keeps host peers external, and rejects legacy build inputs. |
| [`vite.dev.config.ts`](../packages/game/vite.dev.config.ts) | Serves the prebuilt shell and the Game source through the same Vite server. |
| [`check-dist.mjs`](../packages/game/check-dist.mjs) and [`package.test.mjs`](../packages/game/package.test.mjs) | Scan the built artifacts and exercise manifest validation, the mount lifecycle, and package boundaries. |

## Local development

Use the Node version pinned in CI. Configure [registry access for the Studio dependencies](opengame-setup.md) and install both lockfiles from the repository root. [CI configuration](../.github/workflows/ci.yml)

~~~sh
sh scripts/cloud-npm-ci.sh --include=optional
npm ci --prefix packages/game
npm run dev:game:ui
~~~

Open http://127.0.0.1:5173/game only when using the local shell bundled with `@opendesignai/dev-runtime@0.1.0-alpha.0`. This development URL is specific to that version. The OpenDesign shell, Game source, and HMR all use port 5173. Use `npm run dev:game:ui -- --port 5191` to select a different port. The UI-only server needs no backend or container. Its shell provides a degraded session capability, which can display **Session unavailable**.

Build the package with `npm run build:game`. It produces `packages/game/dist/App.js` and its type declarations, then scans the artifacts. Run `npm run test:game` to rebuild and verify the package. The Game product contracts job runs the same tests with both sets of locked dependencies. React, React DOM, React Router, and the OpenDesign contract and SDK are host peers. [Build configuration](../packages/game/vite.config.ts) · [Package tests](../packages/game/package.test.mjs)

## Check the workspace boundary

`npm run test:game` type-checks the [workspace import](../packages/game/fixtures/workspace.ts) against Studio source and generates only the public mount declaration. The shipped entry still renders `GameHome`. To find unresolved dependencies, run `npm run probe:workspace --prefix packages/game`. It builds the real lazy workspace in memory and exits with a failure while forbidden inputs remain. Keep the workspace out of the public entry until this probe and the artifact checks pass.

Register each mounted adapter in its own [mapping fragment](../packages/game/src/host/chrome/mappings.ts). Give the exact repository path, the adapter path relative to the fragment, and the required runtime exports. Declare the listed names explicitly, including named re-exports. The contract test checks each adapter independently before assembly and cannot infer names from star exports. The [resolver](../packages/game/build/resolve-host.ts) applies to the Game dev server and build, including workers. Standalone Studio retains its [browser defaults](../studio/src/gameHostBoundary/).

Bind one [GameHost](../packages/game/src/host/types.ts) before loading the workspace. Keep the concrete event schema and language list with their owners. The shared binding exposes only tracker flushing and read-only translation tools. Capture the binding and account scope when starting asynchronous work. On completion, check that both are still current. Release subscriptions and abort the binding on unmount before starting another mount.

## Move Game Studio into the product

1. **Isolate the existing Game Studio.** Start in `studio/src/motion/game/`. Keep `studio/src/super-agent/` together in OpenGame and integrate it as a single module. Replace direct dependencies on the old shell, auth, billing, reporting, and editor modules in the Game build. Import the workspace from its existing location. Replace `GameHome` with that entry and preserve the `mount(el, ctx)` lifecycle. [Game Studio source](../studio/src/motion/game/) · [Super Agent source](../studio/src/super-agent/) · [Mount entry](../packages/game/src/App.tsx)
2. **Connect host capabilities.** Define adapters where the isolated code needs them. Use `connectShell(ctx.bridge)` for session and host services, and wrap the workspace with `ShellProvider` from `@opendesignai/shell-sdk/react`. Use `createI18n` with a Game-only catalog and load messages by locale. Use `chrome@1` for cross-product navigation, `setTitle`, and `setLeaveGuard`. Release subscriptions and clear leave guards at unmount. Declare each used capability and localize shell navigation with `od.app.nav[].label_i18n`. Route product API requests through a Game client with the same-origin `/api/game` base once the gateway mounts it. [Manifest](../packages/game/open-design.json)
3. **Migrate browser storage.** Replace direct browser storage access with `storage@1` and apply the mappings below. Keep `swrCache` in memory. Keep IndexedDB, service workers, BroadcastChannel, and direct cookie access outside the product. [Storage mappings](#browser-storage-migration) · [Artifact check](../packages/game/check-dist.mjs)
4. **Connect analytics.** Bind `createTracker` from `@opendesignai/shell-sdk/react` to the mount context and send events through `tracking@1`. Preserve `studio_id: "game"` and the `game_*` area values. Coordinate `product_surface` with Motion and the shell before adding it to Game's event schema. Declare `od.tracking.product` as `opengame` and let the shell supply the product identity. Verify that the shell validates and delivers events by product before enabling production tracking. [Tracking events](../tracking/events.ts) · [Manifest](../packages/game/open-design.json)
5. **Isolate styles and portals.** Scope styles to `[data-od-product="game"]`, use the shell's `--od-*` tokens and theme, and mount portals inside the product root. Keep global preflight out of the build. Use `game-*` keyframes and `--game-*` custom property registrations with `inherits: false`. Verify that entry and lazy chunks import their stylesheets, that the `globals.styles` check passes, and that switching products in either theme preserves shell styles. [Artifact check](../packages/game/check-dist.mjs) · [Package tests](../packages/game/package.test.mjs)
6. **Hand off routes and composition.** Mount Game at `/studios/game` on the platform. Define child routes relative to the basename supplied in `ctx.basePath`. Register the Game ESM mount and service in the OpenDesign product registry for build-time composition. Platform route migration and redirects for legacy links are pending a separate proposal. Confirm the handling of existing Game links with Motion and the platform before cutover. Verify direct loads, refresh, back navigation, and product switching in the combined shell. For a future runtime composition, add a Module Federation remote exposing `./App` and verify the remote's CSS and shared React, React DOM, React Router, and SDK peers in the host. [Mount entry](../packages/game/src/App.tsx) · [Build configuration](../packages/game/vite.config.ts)

### Browser storage migration

Set `od.storage.schemaVersion` to `1` when enabling `storage@1`. The shell writes Game keys under `od.game.v1.*`, Motion keys under `od.motion.v1.*`, and shell keys under `od.shell.v1.*`. Declare the following Game migrations in `od.storage.legacyKeys` with the indicated `area`. For prefix rules, put a trailing `*` on both the legacy and target keys so the same suffix is used on each side. On a missing read, the shell copies a matching same-origin value and keeps the legacy value for rollback. Check for duplicate claims in each area across the shell, Motion, and Game before enabling migration.

| Legacy key | Game key | Area |
| --- | --- | --- |
| `om-game-sidebar` | `sidebar` | `local` |
| `om-game-instructions` | `instructions` | `local` |
| `openmotion.assets.has-my-games` | `assets.has-my-games` | `session` |
| `om.game-feed.next-tip.v1` | `feed.next-tip.v1` | `local` |
| `om.game-feed.nudge-dismissed.v1` | `feed.nudge-dismissed.v1` | `session` |
| `om.game-feed.audio.v1` | `feed.audio.v1` | `local` |
| `om.game-feed.seed.v1` | `feed.seed.v1` | `session` |
| `om.game-feed.reactions.v1` | `feed.reactions.v1` | `local` |
| `om.game-feed.reactions.v2:*` | `feed.reactions.v2:*` | `local` |
| `openmotion.game.community.seenIds` | `community.seen-ids` | `local` |
| `openmotion.game.community.following` | `community.following` | `local` |
| `openmotion.game.community.liked` | `community.liked` | `local` |
| `openmotion.game.community.reactions` | `community.reactions` | `local` |
| `openmotion.game.community.followedTopics` | `community.followed-topics` | `local` |
| `openmotion.game.community.migrated` | `community.migrated` | `local` |
| `openmotion.game.community.openTab` | `community.open-tab` | `session` |
| `openmotion.game.community.openTarget` | `community.open-target` | `session` |
| `og.remix-flow.session.v3` | `remix.session.v3` | `session` |
| `og.remix-flow.session.v3:*` | `remix.session.v3:*` | `session` |
| `og.remix-flow.copies.v2` | `remix.copies.v2` | `local` |
| `og.remix-flow.copies.v2:*` | `remix.copies.v2:*` | `local` |
| `og.remix-flow.ai-themes.v1` | `remix.ai-themes.v1` | `local` |
| `og.remix-flow.ai-themes.v1:*` | `remix.ai-themes.v1:*` | `local` |
| `og.remix-flow.strip.v1` | `remix.strip.v1` | `local` |
| `opengame.share-guide.seen.v1` | `share-guide.seen.v1` | `local` |
| `opengame.build-wait.v1` | `build-wait.v1` | `local` |
| `opengame.build-wait.v1:*` | `build-wait.v1:*` | `local` |
| `om.superAgent.favoriteModels.v1` | `agent.favorite-models.v1` | `local` |
| `om.superAgent.agentMemory.v1` | `agent.memory.v1` | `local` |
| `openmotion.launchHostAgent` | `agent.launch-host` | `session` |
| `motion.super-agent.read-result.*` | `agent.read-result:*` | `local` |
| `motion.super-agent.viewed-presentation.*` | `agent.viewed-presentation:*` | `session` |

Remix stores sessions in `sessionStorage` and copies and AI themes in `localStorage`. Cloud diskless mode adds `:<scope>` to all three keys. Build wait uses `localStorage` and adds `:<owner>` in cloud diskless mode when an owner is available. [Remix keys and storage](../studio/src/motion/game/gameSkins.ts) · [Remix scope](../studio/src/motion/game/remixSaveQueue.ts) · [Build wait key](../studio/src/super-agent/buildWaitStore.ts) · [Build wait storage](../studio/src/super-agent/buildWaitStore.ts)

Super Agent stores the launch host cache and viewed presentation receipts in `sessionStorage`. [Launch host cache](../studio/src/super-agent/launchHost.ts) · [Viewed presentation receipts](../studio/src/super-agent/SuperAgentWorkspace.tsx)

Super Agent uses `__opengame_publish_bg__:` as the title prefix for background publish chats. [Publish chat title](../studio/src/super-agent/gamePublish/gamePublishStore.ts) · [Title detection](../studio/src/super-agent/superAgentClient.ts)
