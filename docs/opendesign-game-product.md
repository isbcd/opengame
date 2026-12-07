# OpenGame in the OpenDesign shell

The package name `@opendesignai/game` follows the host's product package convention. The manifest's short name `game` gives the product ownership of `/game/*`. The package uses its own npm lockfile for the OpenDesign dev runtime and Vite 8, so the standalone Studio build can continue using Vite 6. [Manifest](../packages/game/open-design.json) · [Package](../packages/game/package.json)

| File | Responsibility |
| --- | --- |
| [`open-design.json`](../packages/game/open-design.json) | Declares the `./App` mount and the `session@1` capability. |
| [`src/App.tsx`](../packages/game/src/App.tsx) | Connects the shell bridge, mounts the React root, and disposes the router and root on unmount. |
| [`src/GameHome.tsx`](../packages/game/src/GameHome.tsx) | Displays the product name and follows the shell account state. |
| [`vite.config.ts`](../packages/game/vite.config.ts) | Builds the ESM library, keeps host peers external, and rejects legacy modules in the build graph. |
| [`vite.dev.config.ts`](../packages/game/vite.dev.config.ts) | Serves the prebuilt shell and the Game source through the same Vite server. |
| [`check-dist.mjs`](../packages/game/check-dist.mjs) and [`package.test.mjs`](../packages/game/package.test.mjs) | Scan the built artifacts and exercise manifest validation, the mount lifecycle, and package boundaries. |

## Local development

Use the Node version pinned in CI and run these commands from the repository root. [CI configuration](../.github/workflows/ci.yml)

~~~sh
npm ci --prefix packages/game
npm run dev:game:ui
~~~

Open http://127.0.0.1:5173/game. The OpenDesign shell, Game source, and HMR all use port 5173. Use `npm run dev:game:ui -- --port 5191` to select a different port. The UI-only server needs no backend or container. Its shell provides a degraded session capability, which can display **Session unavailable**.

Build the package with `npm run build:game`. It produces `packages/game/dist/App.js` and its type declarations, then scans the artifacts. Run `npm run test:game` to rebuild and verify the package. React, React DOM, React Router, and the OpenDesign contract and SDK are host peers. [Build configuration](../packages/game/vite.config.ts) · [Package tests](../packages/game/package.test.mjs)

## Move Game Studio into the product

1. **Connect the entry.** Copy the isolated Motion `studio/src/game/` module to `packages/game/src/game/`. Render its entry in place of `GameHome` and keep the exported `mount(el, ctx)` and its cleanup contract. Keep the editor kernel and legacy authentication and campaign modules outside the Game graph. Scope Game styles and portals to the product mount element and use the host theme. Check that any new CSS ships with the corresponding product entry or chunk. [Mount entry](../packages/game/src/App.tsx)
2. **Implement `GameHost`.** Supply the moved module with an adapter over `connectShell(ctx.bridge)`. Use the shell for account changes and sign-in, navigation outside Game, locale, storage, and tracking. Add required or optional capabilities to the manifest as callers are connected. Route product API calls through a Game client with the same-origin `/api/game` base when the gateway route is available. Release adapter subscriptions when the product unmounts. [Manifest](../packages/game/open-design.json)
3. **Migrate storage keys.** Use `storage@1` for persistent and session data so the shell writes under `od.game.v1.*`. Inventory the moved module's keys and declare each Game-owned migration in `od.storage.legacyKeys` with its storage area. Check for duplicate claims with Motion before enabling both products. Existing keys to check include `om-game-sidebar`, `om-game-instructions`, and `openmotion.assets.has-my-games`. Keep caches in memory and keep IndexedDB, service workers, BroadcastChannel, and cookie access outside the product. [Artifact check](../packages/game/check-dist.mjs)
4. **Preserve analytics dimensions.** Send events through `tracking@1`. Preserve `product_surface` on the events that use it, along with `studio_id: "game"` and the `game_*` area values. Declare `od.tracking.product` as `opengame` when tracking is wired, and let the shell add the product identity. Coordinate Game's event schema and delivery configuration with the host before turning on production events. [Manifest](../packages/game/open-design.json)
5. **Hand off the routes.** Add child routes to the router with `ctx.basePath` as its basename. Register `game`, its built mount, and the Game service in the OpenDesign product registry when composition is ready. Coordinate redirects for `/studios/game`, `/motion/game`, and `/?page=game` so saved links lead to `/game` and one product owns the route at a time. Verify direct loads, refresh, back navigation, and product switching in the combined shell. [Mount entry](../packages/game/src/App.tsx)
